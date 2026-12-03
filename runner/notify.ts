import { and, eq, gt, inArray, lt, or, sql } from "drizzle-orm";
import { db } from "../db/client";
import { backlogIssues, jobs, notificationSettings, pushDeliveries, pushSubscriptions, type PushSubscriptionRow } from "../db/schema";
import { parseNotificationConfig, pushTestDetailSchema, type PushTestResult } from "../lib/notifications";
import { issueEvents, NOTIFY_WINDOW_MS, notifyEvents, renderNotice, routeEvent, secretValues, testNotice, type Delivery, type Notifier } from "../lib/notify";
import type { JobId } from "../lib/sources/types";
import { vapidFromEnv, webPushNotifier } from "../lib/web-push";

// The notification pass: each tick it derives the notification events (lib/notify.ts), routes each
// one to the devices that should hear about it and sends it to those that have not yet. A delivery
// row keyed by event and device is inserted before the send, so a re-tick, a restart or the other
// partner's runner never sends an event to a device twice: any runner with the VAPID keys may
// send, and the insert decides which one does. A runner without the keys does nothing.
//
// A resolved event sends nothing. Browsers require every push to show a notification, and some
// ignore `silent`, so an update saying "answered" would alert the person again for something that
// no longer needs them, quiet hours included. The notification opens the panel, which shows where
// the item stands now.

/** Most sends one pass makes; the rest wait for the next tick, so a slow push service never holds up the runner's queue. */
export const MAX_SENDS_PER_PASS = 50;
/** A row still sending after this belongs to a runner that died mid-send; the event is sent again, and its tag keeps it to one notification. */
export const SENDING_STALE_MS = 5 * 60_000;
/** Delivery rows are kept this long; an event older than NOTIFY_WINDOW_MS is never sent, so an older row guards nothing. */
export const DELIVERY_KEEP_MS = 7 * 86_400_000;

export type PushSetup = { notifier: Notifier; secrets: readonly string[] };

let cached: { key: string; setup: PushSetup } | undefined;

/** The notifier for this runner's env; null without the VAPID keys. */
export function pushFromEnv(env: Record<string, string | undefined> = process.env): PushSetup | null {
  const vapid = vapidFromEnv(env);
  if (!vapid) return null;
  const key = `${vapid.publicKey}\n${vapid.privateKey}\n${vapid.subject}`;
  if (cached?.key !== key) cached = { key, setup: { notifier: webPushNotifier(vapid), secrets: secretValues(env) } };
  return cached.setup;
}

const keyOf = (eventId: string, deviceId: string) => `${eventId}\n${deviceId}`;

/**
 * Records how a send to a device went: a success clears its failures, a gone device is deleted with
 * its delivery rows, and any other failure counts against the device. Returns whether it is gone.
 */
async function settleDevice(device: Pick<PushSubscriptionRow, "id">, outcome: Delivery, now: Date) {
  if (outcome.ok) {
    await db.update(pushSubscriptions).set({ last_success_at: now, failed_count: 0 }).where(eq(pushSubscriptions.id, device.id));
  } else if (outcome.gone) {
    await db.delete(pushSubscriptions).where(eq(pushSubscriptions.id, device.id));
  } else {
    await db
      .update(pushSubscriptions)
      .set({ failed_count: sql`${pushSubscriptions.failed_count} + 1` })
      .where(eq(pushSubscriptions.id, device.id));
  }
}

export type NotifyResult = "disabled" | { sent: number; held: number; gone: number; failed: number; errors?: string[]; deferred?: true };

export async function notify(push: PushSetup | null = pushFromEnv(), now = new Date()): Promise<NotifyResult> {
  if (!push) return "disabled";
  await db
    .delete(pushDeliveries)
    .where(
      or(
        and(eq(pushDeliveries.state, "sending"), lt(pushDeliveries.created_at, new Date(now.getTime() - SENDING_STALE_MS))),
        lt(pushDeliveries.created_at, new Date(now.getTime() - DELIVERY_KEEP_MS)),
      ),
    );
  const result = { sent: 0, held: 0, gone: 0, failed: 0 };
  const devices = await db.select().from(pushSubscriptions);
  if (devices.length === 0) return result;

  const cutoff = new Date(now.getTime() - NOTIFY_WINDOW_MS);
  const loaded = await db.select().from(jobs).where(or(gt(jobs.updated_at, cutoff), gt(jobs.stage_at, cutoff)));
  const issues = await db.select().from(backlogIssues).where(gt(backlogIssues.kind_at, cutoff));
  const events = [...notifyEvents(loaded), ...issueEvents(issues)].filter((e) => now.getTime() - e.at.getTime() <= NOTIFY_WINDOW_MS);
  if (events.length === 0) return result;

  const configs = new Map((await db.select().from(notificationSettings)).map((row) => [row.person_id, parseNotificationConfig(row.config)]));
  const configOf = (personId: string) => configs.get(personId) ?? parseNotificationConfig(null);
  // Read once, so a pass inserts only for the deliveries no runner has made yet.
  const done = new Set(
    (await db.select().from(pushDeliveries).where(inArray(pushDeliveries.event_id, events.map((e) => e.id)))).map((d) => keyOf(d.event_id, d.subscription_id)),
  );

  const live = new Map(devices.map((d) => [d.id, d]));
  const errors: string[] = [];
  let sends = 0;
  for (const event of events) {
    if (sends >= MAX_SENDS_PER_PASS) break;
    const route = routeEvent(event, [...live.values()], configOf, now);
    result.held += route.held;
    const claimed: PushSubscriptionRow[] = [];
    for (const device of route.send) {
      if (done.has(keyOf(event.id, device.id)) || sends + claimed.length >= MAX_SENDS_PER_PASS) continue;
      try {
        const [row] = await db
          .insert(pushDeliveries)
          // A backlog issue's id is the id its job will have.
          .values({ event_id: event.id, subscription_id: device.id, job_id: event.subject.id as JobId, state: "sending", created_at: now })
          .onConflictDoNothing()
          .returning({ id: pushDeliveries.subscription_id });
        if (row) claimed.push(device);
      } catch (error) {
        // The other runner deleted the device between this pass's read and the insert.
        errors.push(`claim ${event.id} for ${device.id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (claimed.length === 0) continue;
    sends += claimed.length;
    const outcomes = await push.notifier.deliver(renderNotice(event, push.secrets), claimed);
    for (const [i, device] of claimed.entries()) {
      const outcome = outcomes[i] ?? { ok: false, gone: false, error: "no outcome" };
      if (outcome.ok) {
        await db
          .update(pushDeliveries)
          .set({ state: "sent", sent_at: now })
          .where(and(eq(pushDeliveries.event_id, event.id), eq(pushDeliveries.subscription_id, device.id)));
        result.sent++;
      } else if (outcome.gone) {
        live.delete(device.id);
        result.gone++;
      } else {
        // Given back, so the next pass tries again until the device reaches MAX_FAILURES; this pass leaves the device alone.
        await db.delete(pushDeliveries).where(and(eq(pushDeliveries.event_id, event.id), eq(pushDeliveries.subscription_id, device.id)));
        live.delete(device.id);
        result.failed++;
        errors.push(`send ${event.id} to ${device.device} (${device.id}): ${outcome.error}`);
      }
      await settleDevice(device, outcome, now);
    }
  }
  return { ...result, ...(errors.length > 0 && { errors }), ...(sends >= MAX_SENDS_PER_PASS && { deferred: true as const }) };
}

/** The push_test intent: a test notification to every device of the person who asked, whatever their settings say. */
export async function sendPushTest(detail: unknown, push: PushSetup | null = pushFromEnv(), now = new Date()): Promise<PushTestResult> {
  if (!push) return { error: "this runner has no VAPID keys" };
  const { personId, actor } = pushTestDetailSchema.parse(detail);
  const devices = await db.select().from(pushSubscriptions).where(eq(pushSubscriptions.person_id, personId));
  if (devices.length === 0) return { error: "none of your devices has notifications on" };
  const outcomes = await push.notifier.deliver(testNotice(actor), devices);
  const sent: string[] = [];
  const failed: { device: string; error: string }[] = [];
  for (const [i, device] of devices.entries()) {
    const outcome = outcomes[i] ?? { ok: false, gone: false, error: "no outcome" };
    await settleDevice(device, outcome, now);
    if (outcome.ok) sent.push(device.device);
    else failed.push({ device: device.device, error: outcome.gone ? "its browser dropped the subscription, so it was removed" : outcome.error });
  }
  return { sent, ...(failed.length > 0 && { failed }) };
}
