import "./test-guard";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, like } from "drizzle-orm";
import type { JobRow } from "../db/schema";
import type { MergeDecision } from "../lib/merge-decision";
import type { Send } from "../lib/web-push";

// Notifications and Web Push against a fake push service: no request leaves this machine.

const prefix = `NTF${Date.now() % 1_000_000}`;
const OWNER = `owner-${prefix.toLowerCase()}@example.com`;
const PARTNER = `partner-${prefix.toLowerCase()}@example.com`;
process.env.FACTORY_OWNER_EMAILS = `${OWNER},${PARTNER}`;
const TOKEN = `ghp_${"r".repeat(30)}`;
const PRIVATE = "regression-vapid-private-key-0123456789";

const { db } = await import("../db/client");
const { intents, jobs, notificationSettings, people, pushDeliveries, pushSubscriptions } = await import("../db/schema");
const { linearJob } = await import("./fixtures");
const {
  DEFAULT_NOTIFICATIONS,
  deviceLabel,
  inQuietHours,
  notificationConfigSchema,
  parseNotificationConfig,
  pushTestOutcome,
  readNotifications,
  removeDevice,
  requestPushTest,
  saveNotifications,
  setDeviceScope,
  subscribeDevice,
} = await import("../lib/notifications");
const { eventId, MAX_FAILURES, NOTIFY_WINDOW_MS, notifyEvents, reaches, redact, renderNotice, routeEvent } = await import("../lib/notify");
const { vapidFromEnv, webPushNotifier } = await import("../lib/web-push");
const { DELIVERY_KEEP_MS, notify, pushFromEnv, SENDING_STALE_MS, sendPushTest } = await import("../runner/notify");
const { deliveryFor } = await import("../runner/intents");
const { INTENT_KINDS } = await import("../lib/intent-kinds");
const { reportedPush } = await import("../lib/machine");

// --- the fake push service: records every send, answers with a status per endpoint
type Sent = { endpoint: string; notice: { title: string; body: string; url: string; tag: string; urgent: boolean }; options: Parameters<Send>[2] };
const sent: Sent[] = [];
const failing = new Map<string, number>();
const send: Send = async (subscription, payload, options) => {
  // Slow enough that two runners' passes overlap.
  await new Promise((resolve) => setTimeout(resolve, 10));
  const status = failing.get(subscription.endpoint);
  if (status) throw Object.assign(new Error("Received unexpected response code"), { statusCode: status, body: status === 410 ? "push subscription has unsubscribed or expired." : "upstream error" });
  sent.push({ endpoint: subscription.endpoint, notice: JSON.parse(payload), options });
  return { statusCode: 201 };
};
const vapid = { publicKey: "BPublicKeyForTheRegression", privateKey: PRIVATE, subject: "mailto:factory@example.com" };
const runner = () => ({ notifier: webPushNotifier(vapid, send), secrets: [PRIVATE] });
let runnerA = runner();
const runnerB = runner();

const endpoint = (name: string) => `https://push.example/${prefix}/${name}`;
// The test branch is a copy of the live database, so a pass also reaches the owner's real devices. Only the test's own endpoints count.
const mine = (s: Sent) => s.notice.tag.includes(prefix) && s.endpoint.startsWith(endpoint(""));
const since = (mark: number) => sent.slice(mark).filter(mine);
const to = (mark: number, name: string) => since(mark).filter((s) => s.endpoint === endpoint(name));
const key = (n: string) => `${prefix}-${n}`;

const created: string[] = [];
const track = async (n: string, over: Partial<typeof jobs.$inferInsert>) => {
  const row = linearJob(`${prefix}-${n}`, key(n), { title: `Job ${n}`, url: `https://linear.app/x/issue/${key(n)}`, provider: "claudeAgent", ...over });
  await db.insert(jobs).values(row);
  created.push(row.id!);
  return row.id!;
};
const pass = async (setup = runnerA, now?: Date) => {
  const result = await notify(setup, now);
  assert.notEqual(result, "disabled");
  return result as Exclude<typeof result, "disabled">;
};
const decision = (over: Partial<MergeDecision>): MergeDecision => ({
  outcome: "handover",
  reasons: ["Bugbot found a high severity issue."],
  autonomy: "auto",
  evaluatedAt: new Date().toISOString(),
  headSha: "h",
  headSeenAt: null,
  stageEventId: null,
  ...over,
});

const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";
const MAC_CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";
const deps = (email: string | null) => ({
  db,
  user: async () => (email ? { email, emailVerified: true } : null),
  pushConfigured: async () => true,
});
const subscribe = async (email: string, name: string, scope: "mine" | "all", ua = IPHONE) => {
  const outcome = await subscribeDevice(deps(email), { endpoint: endpoint(name), keys: { p256dh: `p256-${name}`, auth: `auth-${name}` }, scope }, ua);
  assert.ok(outcome.ok && outcome.id, `${name} subscribes`);
  return outcome.id;
};
const deviceRow = async (name: string) => (await db.select().from(pushSubscriptions).where(eq(pushSubscriptions.endpoint, endpoint(name))))[0];

try {
  // --- pure rules: settings, quiet hours, routing, the notice
  assert.deepEqual(parseNotificationConfig(null), DEFAULT_NOTIFICATIONS, "no row means every event, at any hour");
  assert.ok(Object.values(DEFAULT_NOTIFICATIONS.events).every(Boolean));
  assert.equal(notificationConfigSchema.safeParse({ quietHours: { start: "22:00", end: "07:00", timeZone: "Mars/Olympus" } }).success, false);
  assert.deepEqual(
    notificationConfigSchema.parse({ quietHours: { start: "22:00:00", end: "07:30:59", timeZone: "UTC" } }).quietHours,
    { start: "22:00", end: "07:30", timeZone: "UTC" },
    "a time input that sends seconds is accepted and trimmed",
  );
  const quiet = { start: "22:00", end: "07:00", timeZone: "Europe/Berlin" };
  assert.equal(inQuietHours(quiet, new Date("2026-10-27T22:30:00Z")), true, "23:30 in Berlin is quiet");
  assert.equal(inQuietHours(quiet, new Date("2026-10-28T05:59:00Z")), true, "06:59 in Berlin is quiet");
  assert.equal(inQuietHours(quiet, new Date("2026-10-28T06:00:00Z")), false, "07:00 in Berlin is not");
  assert.equal(inQuietHours({ start: "09:00", end: "17:00", timeZone: "UTC" }, new Date("2026-10-27T12:00:00Z")), true, "a daytime window");
  assert.equal(inQuietHours({ start: "09:00", end: "09:00", timeZone: "UTC" }, new Date("2026-10-27T09:00:00Z")), false, "start equal to end is never");
  assert.equal(inQuietHours(null, new Date()), false);

  assert.equal(deviceLabel(IPHONE), "iPhone · Safari");
  assert.equal(deviceLabel(MAC_CHROME), "Mac · Chrome");
  assert.equal(deviceLabel(null), "Unknown device");

  assert.equal(reaches({ person_id: "a", scope: "mine" }, "a"), true, "the responsible person's device");
  assert.equal(reaches({ person_id: "b", scope: "mine" }, "a"), false, "not the other person's");
  assert.equal(reaches({ person_id: "b", scope: "all" }, "a"), true, "unless it opted in to all jobs");
  assert.equal(reaches({ person_id: "b", scope: "mine" }, null), true, "a job with no one responsible reaches everyone");

  const pureJob = {
    ...linearJob("pure", "PURE-1", { title: `Fix the ${TOKEN} thing`, stage: "waiting", stage_at: new Date(0), question: `Use ${PRIVATE} for the db?\n\nOr not?`, provider: "codex" }),
    attempt: 1,
    responsible_id: "a",
  } as JobRow;
  const [pureEvent] = notifyEvents([pureJob]);
  assert.equal(pureEvent!.id, eventId(pureJob, "question", new Date(0).toISOString()), "a question's id is its job, attempt, kind and stage report");
  assert.equal(notifyEvents([{ ...pureJob, updated_at: new Date() }])[0]!.id, pureEvent!.id, "the id does not move with updated_at");
  const notice = renderNotice(pureEvent!, [PRIVATE]);
  assert.deepEqual(notice, {
    title: "❓ PURE-1 · Fix the [redacted] thing",
    body: "Question: Use [redacted] for the db? Or not?",
    url: "/inbox?job=PURE-1",
    tag: pureEvent!.id,
    urgent: false,
  });
  assert.equal(redact(`token ${TOKEN} and xoxp-1234567890-abc`), "token [redacted] and [redacted]");
  assert.ok(renderNotice({ ...pureEvent!, reason: "x".repeat(1000) }, []).body.length <= 300, "the body is clipped");

  const mergedAt = new Date().toISOString();
  const autoMerged = { sha: "abcdef1234", method: "squash" as const, at: mergedAt, base: "main", title: "t", commits: 1, via: "auto" as const };
  const mergedJob = { ...pureJob, stage: "merged", session_id: "sess-1", merge_decision: decision({ outcome: "merge", merged: autoMerged }) } as JobRow;
  const [mergedEvent] = notifyEvents([mergedJob]);
  assert.equal(mergedEvent!.kind, "merged");
  assert.equal(renderNotice(mergedEvent!, []).url, "/?run=sess-1", "an update opens the job's run");
  assert.equal(renderNotice({ ...mergedEvent!, subject: { ...mergedJob, session_id: null } }, []).url, "/");
  assert.deepEqual(notifyEvents([{ ...mergedJob, merge_decision: decision({ outcome: "merge", merged: { ...autoMerged, via: "inbox" } }) } as JobRow]), [], "a merge an owner approved is not news");
  const reverted = notifyEvents([{ ...mergedJob, merge_decision: decision({ outcome: "merge", merged: autoMerged, watch: { state: "reverted", until: mergedAt, failed: ["ci"], revertPr: null, reason: null } }) } as JobRow]);
  assert.deepEqual(reverted.map((e) => e.kind).sort(), ["merged", "reverted"]);

  const configs: Record<string, ReturnType<typeof parseNotificationConfig>> = {
    a: DEFAULT_NOTIFICATIONS,
    b: parseNotificationConfig({ events: { questions: false } }),
    c: parseNotificationConfig({ quietHours: { start: "00:00", end: "23:59", timeZone: "UTC" } }),
  };
  const devices = [
    { id: "a1", person_id: "a", scope: "mine" as const, failed_count: 0 },
    { id: "b1", person_id: "b", scope: "all" as const, failed_count: 0 },
    { id: "c1", person_id: "c", scope: "all" as const, failed_count: 0 },
    { id: "a2", person_id: "a", scope: "mine" as const, failed_count: MAX_FAILURES },
  ];
  const noon = new Date("2026-10-27T12:00:00Z");
  const routed = routeEvent(pureEvent!, devices, (p) => configs[p]!, noon);
  assert.deepEqual(routed.send.map((d) => d.id), ["a1"], "b turned questions off, c is in quiet hours and a2 is paused");
  assert.equal(routed.held, 1);
  const urgent = routeEvent({ ...pureEvent!, kind: "revert_failed" }, devices, (p) => configs[p]!, noon);
  assert.deepEqual(urgent.send.map((d) => d.id), ["a1", "b1", "c1"], "an urgent event goes out during quiet hours");

  assert.equal(INTENT_KINDS.push_test.route, "push");
  assert.equal(deliveryFor("push_test", null, "a"), "skip", "a runner without the VAPID keys leaves the test alone");
  assert.equal(deliveryFor("push_test", "b", "a", true), "lease", "any runner with the keys takes it");
  assert.equal(INTENT_KINDS.push_test.attempts, 1, "a runner's error is the answer");

  const now = Date.parse("2026-10-27T12:00:00Z");
  const machine = (report: unknown, seen = now) => ({ last_seen_at: new Date(seen), inventory: { runnerSha: "a", t3: "unknown", connect: "unknown", projects: { source: "unknown" }, repos: [], ...(report !== undefined && { push: report }) } });
  assert.equal(reportedPush([machine(undefined)], now), null, "no runner reports Web Push yet");
  assert.deepEqual(reportedPush([machine({ publicKey: null }), machine({ publicKey: "K" }), machine({ publicKey: "K" })], now), { publicKeys: ["K"] });
  assert.deepEqual(reportedPush([machine({ publicKey: null })], now), { publicKeys: [] }, "reported, but no runner has the keys");
  assert.equal(reportedPush([machine({ publicKey: "K" }, now - 3_600_000)], now), null, "an offline runner does not count");

  assert.equal(vapidFromEnv({ VAPID_PUBLIC_KEY: "p", VAPID_PRIVATE_KEY: "s" }), null, "all three keys or none");
  assert.equal(await notify(pushFromEnv({})), "disabled", "no keys, no notifier");
  assert.deepEqual(await sendPushTest({ personId: "x", actor: OWNER }, null), { error: "this runner has no VAPID keys" });
  const fromEnv = pushFromEnv({ VAPID_PUBLIC_KEY: "p", VAPID_PRIVATE_KEY: PRIVATE, VAPID_SUBJECT: "mailto:x@example.com", PATH: "/bin" });
  assert.ok(fromEnv?.secrets.includes(PRIVATE) && !fromEnv.secrets.includes("/bin"), "the private key is kept out of notices");

  // --- the panel: devices and settings per signed-in owner
  assert.equal((await subscribeDevice(deps("stranger@example.com"), { endpoint: endpoint("x"), keys: { p256dh: "p", auth: "a" } }, IPHONE)).ok, false, "owners only");
  assert.equal((await subscribeDevice(deps(OWNER), { endpoint: "http://push.example/x", keys: { p256dh: "p", auth: "a" } }, IPHONE)).ok, false, "a push endpoint is https");
  assert.deepEqual(await readNotifications(db, OWNER), { config: DEFAULT_NOTIFICATIONS, devices: [] }, "reading creates nothing");
  assert.equal((await db.select().from(people).where(eq(people.email, OWNER))).length, 0);
  const ownerPhone = await subscribe(OWNER, "owner-phone", "mine");
  const [ownerPerson] = await db.select().from(people).where(eq(people.email, OWNER));
  assert.ok(ownerPerson, "subscribing creates the owner's person by their session email");
  const partnerPhone = await subscribe(PARTNER, "partner-phone", "mine");
  const partnerLaptop = await subscribe(PARTNER, "partner-laptop", "mine", MAC_CHROME);
  const [partnerPerson] = await db.select().from(people).where(eq(people.email, PARTNER));
  assert.equal((await setDeviceScope(deps(OWNER), partnerLaptop, "all")).ok, false, "an owner changes only their own devices");
  assert.equal((await setDeviceScope(deps(PARTNER), partnerLaptop, "everything")).ok, false);
  assert.deepEqual(await setDeviceScope(deps(PARTNER), partnerLaptop, "all"), { ok: true }, "the partner's laptop is the backup for every job");
  await removeDevice(deps(OWNER), partnerPhone);
  assert.ok(await deviceRow("partner-phone"), "an owner removes only their own devices");
  const ownerView = await readNotifications(db, OWNER);
  assert.deepEqual(ownerView.devices.map((d) => [d.id, d.device, d.scope]), [[ownerPhone, "iPhone · Safari", "mine"]]);
  assert.ok(!("keys" in ownerView.devices[0]!), "Settings never gets the browser's keys");

  // --- routing by the responsible person, the device's scope, and nothing twice across two runners
  const a = await track("A", { stage: "waiting", stage_at: new Date(), question: "Postgres or SQLite?", responsible_id: ownerPerson!.id });
  const b = await track("B", { stage: "failed", stage_at: new Date(), stage_summary: "Tests failed." });
  const c = await track("C", { stage: "pr", stage_at: new Date(), pr_url: "https://github.com/o/r/pull/3", merge_decision: decision({}), responsible_id: partnerPerson!.id });
  let mark = sent.length;
  const [first, second] = await Promise.all([pass(runnerA), pass(runnerB)]);
  const byJob = (id: string) => since(mark).filter((s) => s.notice.tag.startsWith(`${id}:`)).map((s) => s.endpoint.split("/").at(-1)).sort();
  assert.deepEqual(byJob(a), ["owner-phone", "partner-laptop"], "the owner's question reaches the owner and the partner's all-jobs laptop");
  assert.deepEqual(byJob(b), ["owner-phone", "partner-laptop", "partner-phone"], "a job no one is responsible for reaches every device");
  assert.deepEqual(byJob(c), ["partner-laptop", "partner-phone"], "the partner's handover reaches only the partner");
  assert.equal(since(mark).length, 7, "two runners at once send each event to each device once");
  assert.ok(first.sent + second.sent >= 7);
  const question = to(mark, "owner-phone").find((s) => s.notice.tag.startsWith(`${a}:`))!;
  assert.deepEqual(
    { ...question.notice, tag: question.notice.tag.startsWith(`${a}:1:question:`) },
    { title: `❓ ${key("A")} · Job A`, body: "Question: Postgres or SQLite?", url: `/inbox?job=${key("A")}`, tag: true, urgent: false },
  );
  assert.deepEqual(question.options, { vapidDetails: vapid, TTL: NOTIFY_WINDOW_MS / 1000, urgency: "normal", contentEncoding: "aes128gcm", timeout: 10_000 });
  const rows = await db
    .select()
    .from(pushDeliveries)
    .where(and(inArray(pushDeliveries.job_id, [a, b, c] as JobRow["id"][]), inArray(pushDeliveries.subscription_id, [ownerPhone, partnerPhone, partnerLaptop])));
  assert.equal(rows.length, 7);
  assert.ok(rows.every((r) => r.state === "sent" && r.sent_at));
  assert.ok((await deviceRow("owner-phone"))!.last_success_at, "a send records the device's last success");

  // --- a re-tick and a restart send nothing
  mark = sent.length;
  await pass(runnerA);
  runnerA = runner();
  await pass(runnerA);
  await pass(runnerB);
  assert.equal(since(mark).length, 0, "a re-tick and a restart send nothing");

  // --- each person's own event switches
  assert.equal((await saveNotifications(deps("stranger@example.com"), {})).ok, false, "owners only");
  assert.equal((await saveNotifications(deps(PARTNER), { quietHours: { start: "25:00", end: "07:00", timeZone: "UTC" } })).ok, false);
  assert.deepEqual(await saveNotifications(deps(PARTNER), { events: { failures: false } }), { ok: true });
  assert.equal((await readNotifications(db, PARTNER)).config.events.failures, false);
  assert.equal((await readNotifications(db, OWNER)).config.events.failures, true, "the settings are per person");
  const d = await track("D", { stage: "failed", stage_at: new Date(), stage_summary: "Lint failed." });
  mark = sent.length;
  await pass();
  assert.deepEqual(byJob(d), ["owner-phone"], "the partner turned failures off; the owner did not");

  // --- quiet hours hold back all but the urgent kinds, per person
  const hour = (offset: number) => new Date(Date.now() + offset * 3_600_000).toISOString().slice(11, 16);
  await saveNotifications(deps(OWNER), { quietHours: { start: hour(-1), end: hour(1), timeZone: "UTC" } });
  const e = await track("E", { stage: "waiting", stage_at: new Date(), question: "Night question?" });
  const f = await track("F", {
    stage: "merged",
    stage_at: new Date(),
    pr_url: "https://github.com/o/r/pull/9",
    merge_decision: decision({ outcome: "merge", merged: autoMerged, watch: { state: "revert_failed", until: mergedAt, failed: ["ci"], revertPr: null, reason: "conflict" } }),
  });
  mark = sent.length;
  let result = await pass();
  assert.deepEqual(byJob(e), ["partner-laptop", "partner-phone"], "the owner's quiet hours hold the question for the owner only");
  assert.ok(result.held >= 1);
  const fSends = since(mark).filter((s) => s.notice.tag.startsWith(`${f}:`));
  assert.deepEqual(fSends.filter((s) => s.endpoint === endpoint("owner-phone")).map((s) => s.notice.urgent), [true], "a failed revert reaches the owner at night; the merge update waits");
  assert.equal(fSends.find((s) => s.notice.urgent)!.options.urgency, "high");
  await saveNotifications(deps(OWNER), {});
  mark = sent.length;
  await pass();
  assert.deepEqual(byJob(e), ["owner-phone"], "the held question goes out when quiet hours end");
  assert.deepEqual(
    to(mark, "owner-phone").filter((s) => s.notice.tag.startsWith(`${f}:`)).map((s) => s.notice.tag),
    [`${f}:1:merged:${autoMerged.sha}`],
    "and so does the merge",
  );

  // --- an event older than the window is in the panel only
  const old = await track("OLD", { stage: "waiting", stage_at: new Date(Date.now() - NOTIFY_WINDOW_MS - 60_000), question: "Old?" });
  mark = sent.length;
  await pass();
  assert.deepEqual(byJob(old), []);

  // --- a 410 forgets the device, and its deliveries with it
  failing.set(endpoint("owner-phone"), 410);
  const g = await track("G", { stage: "waiting", stage_at: new Date(), question: "Still there?" });
  mark = sent.length;
  result = await pass();
  assert.ok(result.gone >= 1);
  assert.equal(await deviceRow("owner-phone"), undefined, "a 410 deletes the subscription");
  assert.equal((await db.select().from(pushDeliveries).where(eq(pushDeliveries.subscription_id, ownerPhone))).length, 0, "with its delivery rows");
  assert.deepEqual(byJob(g), ["partner-laptop", "partner-phone"], "the other devices still get it");
  failing.delete(endpoint("owner-phone"));

  // --- other failures are tried again until the device is paused, and enabling it again resumes it
  failing.set(endpoint("partner-phone"), 500);
  const h = await track("H", { stage: "waiting", stage_at: new Date(), question: "Flaky?" });
  mark = sent.length;
  result = await pass();
  assert.match(result.errors!.join("\n"), /send .* to iPhone · Safari .*: 500 upstream error/);
  assert.equal((await deviceRow("partner-phone"))!.failed_count, 1);
  assert.equal((await db.select().from(pushDeliveries).where(and(eq(pushDeliveries.subscription_id, partnerPhone), eq(pushDeliveries.job_id, h as JobRow["id"])))).length, 0, "a failed send gives its row back");
  for (let i = 1; i < MAX_FAILURES; i++) await pass();
  assert.equal((await deviceRow("partner-phone"))!.failed_count, MAX_FAILURES);
  failing.delete(endpoint("partner-phone"));
  mark = sent.length;
  await pass();
  assert.deepEqual(to(mark, "partner-phone"), [], "a paused device gets nothing");
  await subscribe(PARTNER, "partner-phone", "mine");
  assert.equal((await deviceRow("partner-phone"))!.failed_count, 0, "subscribing again forgets the failures");
  await pass();
  assert.deepEqual(byJob(h), ["partner-phone"], "and the device gets what it missed, once");

  // --- a row a dead runner left sending is sent again; a fresh one is another runner's and left alone
  const k = await track("K", { stage: "waiting", stage_at: new Date(), question: "Crashed?" });
  const [kJob] = await db.select().from(jobs).where(eq(jobs.id, k as JobRow["id"]));
  const kEvent = notifyEvents([kJob!])[0]!;
  const stale = new Date(Date.now() - SENDING_STALE_MS - 1000);
  await db.insert(pushDeliveries).values([
    { event_id: kEvent.id, subscription_id: partnerLaptop, job_id: kJob!.id, state: "sending", created_at: stale },
    { event_id: kEvent.id, subscription_id: partnerPhone, job_id: kJob!.id, state: "sending", created_at: new Date() },
  ]);
  const pruned = { event_id: `${prefix}:pruned`, subscription_id: partnerLaptop, job_id: kJob!.id, state: "sent" as const, created_at: new Date(Date.now() - DELIVERY_KEEP_MS - 1000) };
  await db.insert(pushDeliveries).values(pruned);
  mark = sent.length;
  await pass();
  assert.deepEqual(byJob(k), ["partner-laptop"], "the stale row is sent again; the fresh one is in flight elsewhere");
  assert.equal((await db.select().from(pushDeliveries).where(eq(pushDeliveries.event_id, pruned.event_id))).length, 0, "old rows are pruned");

  // --- secrets never reach a push service
  await track("L", { title: `Leak ${TOKEN}`, stage: "failed", stage_at: new Date(), stage_summary: `Failed with VAPID_PRIVATE_KEY=${PRIVATE}` });
  await pass();
  for (const s of sent) {
    const body = JSON.stringify(s.notice);
    assert.ok(!body.includes(TOKEN) && !body.includes(PRIVATE), `${s.notice.tag} carries no secret`);
  }

  // --- Send test, from Settings to the runner
  assert.equal((await requestPushTest(deps("stranger@example.com"), randomUUID())).ok, false, "owners only");
  assert.match(JSON.stringify(await requestPushTest({ ...deps(PARTNER), pushConfigured: async () => false }, randomUUID())), /No online runner has the VAPID keys/);
  const requested = await requestPushTest(deps(PARTNER), randomUUID());
  assert.ok(requested.ok);
  const [intent] = await db.select().from(intents).where(eq(intents.id, requested.intentId));
  assert.equal(intent!.kind, "push_test");
  assert.deepEqual(await pushTestOutcome(deps(PARTNER), requested.intentId), { status: "pending" });
  mark = sent.length;
  const tested = await sendPushTest(JSON.parse(intent!.detail!), runnerA);
  assert.deepEqual(tested.sent?.sort(), ["Mac · Chrome", "iPhone · Safari"]);
  assert.equal(tested.failed, undefined);
  assert.deepEqual(sent.slice(mark).map((s) => s.endpoint).sort(), [endpoint("partner-laptop"), endpoint("partner-phone")], "the test reaches each of the person's devices");
  assert.match(sent.at(-1)!.notice.body, new RegExp(`Test sent by ${PARTNER}`));
  await db.update(intents).set({ handled_at: new Date(), result: JSON.stringify({ sent: ["iPhone · Safari", "Mac · Chrome"] }) }).where(eq(intents.id, requested.intentId));
  assert.deepEqual(await pushTestOutcome(deps(PARTNER), requested.intentId), { status: "done", message: "Sent to iPhone · Safari and Mac · Chrome." });
  failing.set(endpoint("partner-phone"), 410);
  const half = await sendPushTest(JSON.parse(intent!.detail!), runnerA);
  assert.deepEqual(half, { sent: ["Mac · Chrome"], failed: [{ device: "iPhone · Safari", error: "its browser dropped the subscription, so it was removed" }] });
  assert.equal(await deviceRow("partner-phone"), undefined);
  await db.update(intents).set({ result: JSON.stringify(half) }).where(eq(intents.id, requested.intentId));
  assert.deepEqual(await pushTestOutcome(deps(PARTNER), requested.intentId), {
    status: "failed",
    message: "Sent to Mac · Chrome, but iPhone · Safari (its browser dropped the subscription, so it was removed) failed.",
  });
  assert.deepEqual(await sendPushTest({ personId: ownerPerson!.id, actor: OWNER }, runnerA), { error: "none of your devices has notifications on" });

  console.log("notify regressions passed");
} finally {
  if (created.length > 0) {
    await db.delete(pushDeliveries).where(inArray(pushDeliveries.job_id, created as JobRow["id"][]));
    await db.delete(jobs).where(inArray(jobs.id, created as JobRow["id"][]));
  }
  await db.delete(pushSubscriptions).where(like(pushSubscriptions.endpoint, `https://push.example/${prefix}/%`));
  await db.delete(intents).where(like(intents.id, "panel:push_test:%"));
  const ours = await db.select({ id: people.id }).from(people).where(inArray(people.email, [OWNER, PARTNER]));
  if (ours.length > 0) {
    await db.delete(notificationSettings).where(inArray(notificationSettings.person_id, ours.map((p) => p.id)));
    await db.delete(people).where(inArray(people.id, ours.map((p) => p.id)));
  }
}
process.exit(0);
