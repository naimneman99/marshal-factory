import { and, desc, eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { z } from "zod";
import * as schema from "@/db/schema";
import { intents, notificationSettings, pushSubscriptions, type PushSubscriptionRow } from "@/db/schema";
import { isOwner, type SessionUser } from "@/lib/auth/owner";
import { knownIntentKind } from "@/lib/intent-kinds";
import { ensurePerson, personByEmail } from "@/lib/people";

// Each person's notification settings and devices, as the panel's Settings edits them; the runner's
// pass (runner/notify.ts) reads them every tick. The settings are per person, so each partner keeps
// their own quiet hours and events; without a row a person hears about every event at any hour.
// A device is a browser's Web Push subscription, with its own scope: the person's jobs and
// unassigned ones, or every job (lib/notify.ts).
//
// Quiet hours hold back everything but the urgent kinds. Nothing is queued: an event still waiting
// when quiet hours end is sent then, and one that resolved meanwhile never is.

/** Some browsers' time inputs send seconds too; they are dropped. */
const timeSchema = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/, "Use a time like 22:00.")
  .transform((time) => time.slice(0, 5));

export const validTimeZone = (zone: string) => {
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
};

export const quietHoursSchema = z.object({
  start: timeSchema,
  end: timeSchema,
  timeZone: z.string().trim().refine(validTimeZone, "Unknown time zone."),
});
export type QuietHours = z.infer<typeof quietHoursSchema>;

const eventsSchema = z
  .object({
    questions: z.boolean().default(true),
    reviews: z.boolean().default(true),
    failures: z.boolean().default(true),
    reverts: z.boolean().default(true),
    stops: z.boolean().default(true),
    merges: z.boolean().default(true),
    backlog: z.boolean().default(true),
  })
  .prefault({});

export const notificationConfigSchema = z.object({
  events: eventsSchema,
  quietHours: quietHoursSchema.nullable().default(null),
});
export type NotificationConfig = z.output<typeof notificationConfigSchema>;
export type NotificationInput = z.input<typeof notificationConfigSchema>;

export const DEFAULT_NOTIFICATIONS: NotificationConfig = notificationConfigSchema.parse({});

/** A row that no longer parses falls back to the defaults rather than silencing its person. */
export const parseNotificationConfig = (value: unknown): NotificationConfig => notificationConfigSchema.safeParse(value ?? {}).data ?? DEFAULT_NOTIFICATIONS;

const minutesOf = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));

/** Whether `now` falls in the quiet hours, read on the zone's clock; start equal to end means never. */
export function inQuietHours(quiet: QuietHours | null, now: Date) {
  if (!quiet) return false;
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: quiet.timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(now);
  const local = Number(parts.find((p) => p.type === "hour")?.value) * 60 + Number(parts.find((p) => p.type === "minute")?.value);
  const start = minutesOf(quiet.start);
  const end = minutesOf(quiet.end);
  if (start === end) return false;
  return start < end ? local >= start && local < end : local >= start || local < end;
}

/** A short name for a device from its user agent, so a person can tell their devices apart in Settings. */
export function deviceLabel(userAgent: string | null | undefined) {
  const ua = userAgent ?? "";
  const os = /iPhone/.test(ua)
    ? "iPhone"
    : /iPad/.test(ua)
      ? "iPad"
      : /Android/.test(ua)
        ? "Android"
        : /Mac OS X|Macintosh/.test(ua)
          ? "Mac"
          : /Windows/.test(ua)
            ? "Windows"
            : /Linux/.test(ua)
              ? "Linux"
              : null;
  const browser = /Edg\//.test(ua) ? "Edge" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\/|CriOS\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : null;
  return [os, browser].filter(Boolean).join(" · ") || "Unknown device";
}

type Db = NodePgDatabase<typeof schema>;

export type NotificationDeps = {
  db: Db;
  user: () => Promise<SessionUser | null | undefined>;
  /** Whether an online runner reports the VAPID keys. */
  pushConfigured: () => Promise<boolean>;
  now?: () => Date;
};

export type NotificationOutcome = { ok: true; message?: string } | { ok: false; message: string };

const OWNER_ONLY = "Only the factory owners can change notifications.";
const at = (deps: Pick<NotificationDeps, "now">) => (deps.now ?? (() => new Date()))();

/** A device as Settings shows it; the endpoint tells the browser which device is itself, and the keys stay on the server. */
export type DeviceView = Pick<PushSubscriptionRow, "id" | "endpoint" | "device" | "scope" | "created_at" | "last_success_at" | "failed_count">;
export type NotificationsView = { config: NotificationConfig; devices: DeviceView[] };

/** What Settings shows a signed-in owner: their settings and their devices, newest first. Nothing is created by reading. */
export async function readNotifications(database: Pick<Db, "select">, email: string): Promise<NotificationsView> {
  const person = await personByEmail(database, email);
  if (!person) return { config: DEFAULT_NOTIFICATIONS, devices: [] };
  const [row] = await database.select().from(notificationSettings).where(eq(notificationSettings.person_id, person.id));
  const devices = await database
    .select({
      id: pushSubscriptions.id,
      endpoint: pushSubscriptions.endpoint,
      device: pushSubscriptions.device,
      scope: pushSubscriptions.scope,
      created_at: pushSubscriptions.created_at,
      last_success_at: pushSubscriptions.last_success_at,
      failed_count: pushSubscriptions.failed_count,
    })
    .from(pushSubscriptions)
    .where(eq(pushSubscriptions.person_id, person.id))
    .orderBy(desc(pushSubscriptions.created_at));
  return { config: parseNotificationConfig(row?.config), devices };
}

const signedInOwner = async (deps: Pick<NotificationDeps, "user">) => {
  const user = await deps.user();
  return user && isOwner(user) ? user : null;
};

export async function saveNotifications(deps: NotificationDeps, input: unknown): Promise<NotificationOutcome> {
  const user = await signedInOwner(deps);
  if (!user) return { ok: false, message: OWNER_ONLY };
  const parsed = notificationConfigSchema.safeParse(input);
  if (!parsed.success) return { ok: false, message: parsed.error.issues[0]?.message ?? "The notification settings are not valid." };
  const person = await ensurePerson(deps.db, user.email, at(deps));
  const values = { config: parsed.data, updated_at: at(deps) };
  await deps.db
    .insert(notificationSettings)
    .values({ person_id: person.id, ...values })
    .onConflictDoUpdate({ target: notificationSettings.person_id, set: values });
  return { ok: true };
}

export const PUSH_SCOPES = ["mine", "all"] as const;
export type PushScope = (typeof PUSH_SCOPES)[number];
export const SCOPE_LABELS: Record<PushScope, string> = { mine: "My jobs and unassigned ones", all: "All jobs" };
const pushScopeSchema = z.enum(PUSH_SCOPES);

/** A browser's PushSubscription as toJSON gives it; the push service's endpoint is always https. */
export const deviceInputSchema = z.object({
  endpoint: z.url({ protocol: /^https$/ }),
  keys: z.object({ p256dh: z.string().min(1), auth: z.string().min(1) }),
  scope: pushScopeSchema.default("mine"),
});
export type DeviceInput = z.input<typeof deviceInputSchema>;

/**
 * Enables notifications on the browser that sent this. The endpoint is the device: subscribing
 * again replaces its keys and owner and forgets its failures, which is how a paused device comes back.
 */
export async function subscribeDevice(deps: NotificationDeps, input: unknown, userAgent: string | null): Promise<NotificationOutcome & { id?: string }> {
  const user = await signedInOwner(deps);
  if (!user) return { ok: false, message: OWNER_ONLY };
  const parsed = deviceInputSchema.safeParse(input);
  if (!parsed.success) return { ok: false, message: "The browser's subscription is not valid." };
  const now = at(deps);
  const person = await ensurePerson(deps.db, user.email, now);
  const values = {
    person_id: person.id,
    keys: parsed.data.keys,
    scope: parsed.data.scope,
    user_agent: userAgent,
    device: deviceLabel(userAgent),
    failed_count: 0,
  };
  const [row] = await deps.db
    .insert(pushSubscriptions)
    .values({ id: crypto.randomUUID(), endpoint: parsed.data.endpoint, created_at: now, ...values })
    .onConflictDoUpdate({ target: pushSubscriptions.endpoint, set: values })
    .returning({ id: pushSubscriptions.id });
  return { ok: true, id: row!.id };
}

/** One of the signed-in owner's own devices, as a condition; an owner with no person yet has none. */
async function ownDevice(deps: NotificationDeps, id: string) {
  const user = await signedInOwner(deps);
  if (!user) return null;
  const person = await personByEmail(deps.db, user.email);
  return and(eq(pushSubscriptions.id, id), eq(pushSubscriptions.person_id, person?.id ?? ""));
}

/** Removes one of the owner's own devices; the browser drops its subscription itself. */
export async function removeDevice(deps: NotificationDeps, id: string): Promise<NotificationOutcome> {
  const own = await ownDevice(deps, id);
  if (!own) return { ok: false, message: OWNER_ONLY };
  await deps.db.delete(pushSubscriptions).where(own);
  return { ok: true };
}

export async function setDeviceScope(deps: NotificationDeps, id: string, scope: unknown): Promise<NotificationOutcome> {
  const own = await ownDevice(deps, id);
  if (!own) return { ok: false, message: OWNER_ONLY };
  const parsed = pushScopeSchema.safeParse(scope);
  if (!parsed.success) return { ok: false, message: "Pick my jobs or all jobs." };
  const updated = await deps.db.update(pushSubscriptions).set({ scope: parsed.data }).where(own).returning({ id: pushSubscriptions.id });
  return updated.length > 0 ? { ok: true } : { ok: false, message: "That device is no longer subscribed." };
}

export const pushTestDetailSchema = z.object({ personId: z.string(), actor: z.string() });
const requestIdSchema = z.uuid();

/** Records a push_test intent; a runner with the VAPID keys sends a test to every device of the owner's. */
export async function requestPushTest(deps: NotificationDeps, requestId: string): Promise<{ ok: true; intentId: string } | { ok: false; message: string }> {
  const user = await signedInOwner(deps);
  if (!user) return { ok: false, message: OWNER_ONLY };
  if (!requestIdSchema.safeParse(requestId).success) return { ok: false, message: "The request is not valid." };
  if (!(await deps.pushConfigured())) {
    return { ok: false, message: "No online runner has the VAPID keys. Add them to the runner's .env.local and restart it." };
  }
  const person = await personByEmail(deps.db, user.email);
  if (!person) return { ok: false, message: "None of your devices has notifications on." };
  const id = `panel:push_test:${requestId}`;
  await deps.db
    .insert(intents)
    .values({ id, kind: knownIntentKind("push_test"), detail: JSON.stringify({ personId: person.id, actor: user.email }), created_at: at(deps) })
    .onConflictDoNothing();
  return { ok: true, intentId: id };
}

export const pushTestResultSchema = z.object({
  error: z.string().optional(),
  sent: z.array(z.string()).optional(),
  failed: z.array(z.object({ device: z.string(), error: z.string() })).optional(),
});
export type PushTestResult = z.infer<typeof pushTestResultSchema>;

export type PushTestOutcome = { status: "pending" } | { status: "done"; message: string } | { status: "failed"; message: string };

const list = (items: readonly string[]) => (items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`);

export async function pushTestOutcome(deps: Pick<NotificationDeps, "db" | "user">, intentId: string): Promise<PushTestOutcome> {
  if (!isOwner(await deps.user())) return { status: "failed", message: OWNER_ONLY };
  const [intent] = await deps.db.select().from(intents).where(and(eq(intents.id, intentId), eq(intents.kind, "push_test")));
  if (!intent) return { status: "failed", message: "No such request." };
  // A failed try stays open for the retry, so its error is final only once the intent is closed.
  if (!intent.handled_at) return { status: "pending" };
  const result = pushTestResultSchema.safeParse(intent.result ? JSON.parse(intent.result) : {}).data;
  if (!result) return { status: "failed", message: "The runner's answer could not be read." };
  if (result.error) return { status: "failed", message: `The runner could not send it: ${result.error}` };
  const sent = result.sent ?? [];
  const failed = (result.failed ?? []).map((f) => `${f.device} (${f.error})`);
  if (failed.length === 0) return { status: "done", message: `Sent to ${list(sent)}.` };
  return { status: "failed", message: `${sent.length > 0 ? `Sent to ${list(sent)}, but` : "Nothing was sent:"} ${list(failed)} failed.` };
}
