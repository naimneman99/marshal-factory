import "./test-guard";
import assert from "node:assert/strict";
import { eq, inArray, like } from "drizzle-orm";
import type { Job } from "../lib/sources/types";

const { db } = await import("../db/client");
const { events, jobs, runs } = await import("../db/schema");
const { linearJob } = await import("./fixtures");
const { jobId } = await import("../lib/sources/shapes");
const { planResume } = await import("../lib/sources/linear");
const { parseJob } = await import("../lib/sources");
const { github } = await import("../lib/github/pulls");
const { TEST_MACHINE_ID } = await import("../lib/config");
const { eventSchema } = await import("../lib/events");
const { ingest } = await import("../lib/ingest");
const { hosts, WakeDeferredError } = await import("../lib/host");
const { activeUsageLimit, parseUsageLimit, usageWaitSummary } = await import("../lib/usage-limit");
const { ingestClient, resumeUsageLimited, threads, watchdog } = await import("../runner/ops");
const { inferUntracked } = await import("../runner/untracked");
type ThreadRead = Awaited<ReturnType<typeof threads.read>>;

// The notice, read in the zone it names, else the given one; a session notice is never more than its window ahead.
{
  const now = new Date("2026-12-02T14:10:00Z");
  const table: [message: string | null, resetsAt: string | null][] = [
    ["You've hit your session limit · resets 3pm (UTC)", "2026-12-02T15:00:00Z"],
    ["You've hit your session limit · resets 2:30pm (America/Argentina/Buenos_Aires)", "2026-12-02T17:30:00Z"],
    ["You’ve hit your 5-hour limit ∙ resets 3:45 pm", "2026-12-02T15:45:00Z"],
    ["You've hit your session limit • resets 15:30", "2026-12-02T15:30:00Z"],
    ["You've hit your session limit - resets 3pm (UTC)", "2026-12-02T15:00:00Z"],
    ["5-hour limit reached ∙ resets 4pm", "2026-12-02T16:00:00Z"],
    // Claude Code can follow the zone with the API error.
    ["You've hit your 5-hour limit · resets 1pm (America/Argentina/Buenos_Aires) (error type rate_limit, HTTP 429, request id req_1, model sent to the API: claude-opus)", "2026-12-02T16:00:00Z"],
    // Read late, as after a sandbox ran on while the runner slept: the session reset already passed.
    ["You've hit your session limit · resets 1:40am (America/Argentina/Buenos_Aires)", "2026-12-02T04:40:00Z"],
    ["You've hit your limit · resets 1pm (UTC)", "2026-12-02T13:00:00Z"],
    // A weekly limit names itself and resets at the next such time, or on its date.
    ["You've hit your weekly limit · resets 1pm", "2026-12-03T13:00:00Z"],
    ["You've hit your weekly limit · resets Dec 5, 10am (Europe/London)", "2026-12-05T10:00:00Z"],
    ["Opus weekly limit reached ∙ resets Dec 3 at 3:30 pm (America/New_York)", "2026-12-03T20:30:00Z"],
    ["You've hit your Opus limit · resets Jul 1, 9am (Europe/London)", "2026-07-01T08:00:00Z"],
    ["spend limit reached · resets Dec 1", "2026-12-01T00:00:00Z"],
    // An unknown zone falls back to the given one.
    ["You've hit your session limit · resets 3pm (Mars/Olympus)", "2026-12-02T15:00:00Z"],
    // A notice whose time can't be read is retried an hour later.
    ["You've hit your session limit · resets soon", "2026-12-02T15:10:00Z"],
    ["You've hit your session limit · resets 15 (UTC)", "2026-12-02T15:10:00Z"],
    ["You've hit your session limit · resets 13pm", "2026-12-02T15:10:00Z"],
    ["Done. The PR is up.", null],
    ["I saw `You've hit your session limit · resets 3pm` in the logs.", null],
    ["You've hit your session limit", null],
    [null, null],
  ];
  for (const [message, expected] of table) {
    const parsed = parseUsageLimit(message, now, "UTC");
    assert.equal(parsed?.resetsAt.toISOString() ?? null, expected && new Date(expected).toISOString(), String(message));
  }
  assert.equal(parseUsageLimit("You've hit your session limit · resets 11am", now, "America/New_York")?.resetsAt.toISOString(), "2026-12-02T16:00:00.000Z", "a notice without a zone is read in the given one");
  assert.equal(parseUsageLimit("You've hit your weekly limit · resets Jan 2, 9am (UTC)", new Date("2026-12-30T12:00:00Z"))?.resetsAt.toISOString(), "2027-01-02T09:00:00.000Z", "across New Year");
  assert.equal(parseUsageLimit("  You've hit your session limit · resets 3pm (UTC)\n/upgrade for more", now)?.notice, "You've hit your session limit · resets 3pm (UTC)", "the notice is its own line");
  assert.equal(usageWaitSummary(new Date("2026-12-02T15:00:00Z"), now, "UTC"), "Hit the usage limit; resumes after 15:00 (UTC).");
  assert.equal(usageWaitSummary(new Date("2026-12-05T15:00:00Z"), now, "Europe/London"), "Hit the usage limit; resumes after 5 Dec, 15:00 (Europe/London).", "with the day when it is not today");
}

const stamp = Date.now() % 1_000_000;
const key = (name: string) => `UL${name}-${stamp}`;
const keys: string[] = [];
const row = async (k: string) => (await db.select().from(jobs).where(eq(jobs.key, k)))[0]!;
const hourAgo = new Date(Date.now() - 3_600_000);

async function insert(name: string, over: Partial<typeof jobs.$inferInsert>) {
  const k = key(name);
  keys.push(k);
  await db.insert(jobs).values(
    linearJob(`usage-limit-regress-${k}`, k, { machine_id: TEST_MACHINE_ID, stage: "implementing", stage_at: hourAgo, stage_event_id: `e-${k}`, provider: "claudeAgent", t3_thread_id: `thread-${k}`, updated_at: hourAgo, ...over }),
  );
  return k;
}

let ingestDown = false;
ingestClient.post = async (event) => {
  if (ingestDown) throw new Error("ingest is down");
  return ingest(db, [eventSchema.parse(event)]);
};
github.pullRequestForBranch = async () => null;
const shown = new Map<string, ThreadRead>();
threads.read = async (threadId) => shown.get(threadId!) ?? { state: "running", status: "running", lastMessage: null };
const sent: { threadId: string; message: string }[] = [];
const refusing = new Set<string>();
threads.send = async (threadId, message) => {
  if (refusing.has(threadId)) throw new Error(`t3 refused ${threadId}`);
  sent.push({ threadId, message });
  // A message starts a run, and the thread's notice is no longer its last word.
  shown.set(threadId, { state: "running", status: "running", lastMessage: null });
};
let wake: () => Promise<ReturnType<typeof hosts.forJob>> = async () => {
  throw new WakeDeferredError("no room");
};
hosts.wake = () => wake();
const eventsOf = async (k: string) => (await db.select().from(events).where(eq(events.job_key, k))).map((e) => e.event_id).sort();
const sentTo = (k: string) => sent.filter((s) => s.threadId === `thread-${k}`);

// A session notice two hours ahead, to the minute, so it reads the same on every pass.
const reset = new Date(Math.floor((Date.now() + 2 * 3_600_000) / 60_000) * 60_000);
const notice = `You've hit your session limit · resets ${reset.getUTCHours()}:${String(reset.getUTCMinutes()).padStart(2, "0")} (UTC)`;
const stopped: ThreadRead = { state: "stopped", status: "completed", lastMessage: notice };
const afterReset = new Date(reset.getTime() + 1_000);

try {
  // The record goes on the row before the event, so a post that fails is redone with the same event.
  const RETRY = await insert("RETRY", {});
  shown.set(`thread-${RETRY}`, stopped);
  ingestDown = true;
  await assert.rejects(watchdog(), /ingest is down/);
  const half = await row(RETRY);
  assert.equal(half.stage, "implementing", "nothing moved while ingest is down");
  assert.equal(activeUsageLimit(half), null, "and the record it left is not the job's wait");
  ingestDown = false;
  assert.ok((await watchdog()).includes(`${RETRY}:usage`));
  const retried = await row(RETRY);
  assert.deepEqual([retried.stage, retried.stage_event_id], ["waiting", half.usage_limit!.eventId], "the next pass moves it with the same event");

  // A tracked run that stopped on the limit, nudged before, and an untracked one: both wait.
  const TRACKED = await insert("TRACKED", { nudged_at: hourAgo, nudged_stage: "implementing" });
  const UNTRACKED = await insert("UNTRACKED", { provider: "codex", stage: "triage" });
  const WORKING = await insert("WORKING", {});
  shown.set(`thread-${TRACKED}`, stopped);
  shown.set(`thread-${UNTRACKED}`, stopped);
  shown.set(`thread-${WORKING}`, { state: "stopped", status: "completed", lastMessage: "Pushed the fix." });
  assert.deepEqual(await inferUntracked({ only: [UNTRACKED], now: Date.now() + 3_600_000 }), [], "untracked inference leaves a usage-limit notice to the watchdog");
  assert.equal((await row(UNTRACKED)).question, null, "and asks no question with it");

  const actions = await watchdog();
  assert.ok(actions.includes(`${TRACKED}:usage`) && actions.includes(`${UNTRACKED}:usage`), JSON.stringify(actions));
  assert.ok(actions.includes(`${WORKING}:nudged`), "a stopped thread with any other message is nudged as before");
  const tracked = await row(TRACKED);
  assert.equal(tracked.stage, "waiting");
  assert.equal(tracked.question, null, "a usage wait asks the owner nothing");
  assert.match(tracked.stage_summary!, /^Hit the usage limit; resumes after (\d+ \w+, )?\d\d:\d\d \(.+\)\.$/);
  assert.deepEqual([tracked.nudged_at, tracked.nudged_stage], [null, null], "the wait clears the old nudge");
  assert.deepEqual(activeUsageLimit(tracked), { resetsAt: reset.toISOString(), stage: "implementing", eventId: tracked.stage_event_id, notice });
  assert.match(tracked.stage_event_id!, /^usage:/);
  assert.equal(activeUsageLimit(await row(UNTRACKED))?.stage, "triage", "the untracked run remembers its stage too");
  assert.equal(planResume(parseJob(tracked) as Job<"linear">, { state: { name: "In Progress", type: "started" }, comments: [{ id: "c-1", body: "ok", createdAt: new Date().toISOString() }] }).kind, "wait", "a reply on the issue does not resume a usage wait");

  const waited = await eventsOf(TRACKED);
  assert.ok(!(await watchdog()).some((a) => a.startsWith(TRACKED)), "the watchdog leaves a waiting job alone");
  assert.deepEqual(await eventsOf(TRACKED), waited, "and posts nothing");

  // Before the reset nothing is sent; after it the same thread goes on, in the same attempt.
  const only = { only: keys };
  assert.deepEqual(await resumeUsageLimited(only), [], "nothing before the reset");
  const resumed = await resumeUsageLimited({ ...only, now: afterReset });
  assert.ok(Array.isArray(resumed) && resumed.includes(`${TRACKED}:resumed`) && resumed.includes(`${UNTRACKED}:resumed`), JSON.stringify(resumed));
  const back = await row(TRACKED);
  assert.deepEqual([back.stage, back.attempt, back.t3_thread_id, back.stage_summary], ["implementing", 1, `thread-${TRACKED}`, "Usage limit reset; resumed."]);
  assert.equal(activeUsageLimit(back), null, "the wait is over");
  assert.ok(back.usage_limit?.resumedAt, "and says when it was resumed");
  assert.equal(sentTo(TRACKED).length, 1);
  assert.match(sentTo(TRACKED)[0]!.message, /^Usage limit reset: continue the factory playbook \(.+factory\.md\) where you left off and call report_stage with your current stage\.$/);
  assert.equal((await row(UNTRACKED)).stage, "triage", "each goes back to the stage it left");
  assert.deepEqual(await resumeUsageLimited({ ...only, now: afterReset }), [], "a second pass sends nothing");
  assert.equal(sentTo(TRACKED).length, 1);

  // A send T3 refuses gives the claim back; the next pass sends.
  const SEND = await insert("SEND", {});
  shown.set(`thread-${SEND}`, stopped);
  await watchdog();
  refusing.add(`thread-${SEND}`);
  const refused = await resumeUsageLimited({ ...only, now: afterReset });
  assert.ok(!Array.isArray(refused) && refused.errors.some((e) => e.key === SEND && /t3 refused/.test(e.error)), JSON.stringify(refused));
  const unclaimed = await row(SEND);
  assert.deepEqual([unclaimed.stage, unclaimed.usage_limit?.resumedAt], ["waiting", undefined], "the claim is given back");
  refusing.clear();
  assert.deepEqual(await resumeUsageLimited({ ...only, now: afterReset }), [`${SEND}:resumed`]);

  // The thread has the message but the event fails: the next pass posts it without sending again.
  const POST = await insert("POST", {});
  shown.set(`thread-${POST}`, stopped);
  await watchdog();
  ingestDown = true;
  const down = await resumeUsageLimited({ ...only, now: afterReset });
  assert.ok(!Array.isArray(down) && down.errors.some((e) => e.key === POST), JSON.stringify(down));
  assert.equal((await row(POST)).stage, "waiting");
  ingestDown = false;
  assert.deepEqual(await resumeUsageLimited({ ...only, now: afterReset }), [`${POST}:resumed`]);
  assert.equal((await row(POST)).stage, "implementing");
  assert.equal(sentTo(POST).length, 1, "sent once");

  // A hibernated job is woken for it; a wake with no room waits for a later pass.
  const ASLEEP = await insert("ASLEEP", {});
  shown.set(`thread-${ASLEEP}`, stopped);
  await watchdog();
  await db.update(jobs).set({ sandbox_snapshot: "im-snap-asleep" }).where(eq(jobs.key, ASLEEP));
  assert.deepEqual(await resumeUsageLimited({ ...only, now: afterReset }), [`${ASLEEP}:wake-deferred`]);
  assert.equal((await row(ASLEEP)).usage_limit?.resumedAt, undefined, "a deferred wake gives the claim back");
  assert.equal(sentTo(ASLEEP).length, 0);
  wake = async () => hosts.forJob({ key: ASLEEP, sandbox_id: null, sandbox_snapshot: null });
  assert.deepEqual(await resumeUsageLimited({ ...only, now: afterReset }), [`${ASLEEP}:resumed`]);
  assert.equal(sentTo(ASLEEP).length, 1);

  // A thread gone by the reset fails the job.
  const GONE = await insert("GONE", {});
  shown.set(`thread-${GONE}`, stopped);
  await watchdog();
  shown.set(`thread-${GONE}`, { state: "gone", status: null, lastMessage: null });
  assert.deepEqual(await resumeUsageLimited({ ...only, now: afterReset }), [`${GONE}:failed`]);
  const gone = await row(GONE);
  assert.deepEqual([gone.stage, gone.stage_summary], ["failed", "Watchdog stopped this run: the usage limit reset, but its T3 thread is gone."]);

  // A report that moved the job on since makes the record stale: nothing is sent for it.
  const MOVED = await insert("MOVED", {});
  shown.set(`thread-${MOVED}`, stopped);
  await watchdog();
  await ingest(db, [eventSchema.parse({ eventId: `moved-${MOVED}`, sessionId: `s-${MOVED}`, at: Date.now(), kind: "stage", stage: "implementing", summary: "Back at it.", jobKey: MOVED })]);
  assert.deepEqual(await resumeUsageLimited({ ...only, now: afterReset }), []);
  assert.equal(sentTo(MOVED).length, 0);

  console.log("usage-limit regressions passed");
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  if (keys.length > 0) {
    await db.delete(events).where(inArray(events.job_key, keys));
    await db.delete(runs).where(inArray(runs.job_key, keys));
  }
  await db.delete(jobs).where(like(jobs.id, `${jobId("linear", "usage-limit-regress-")}%`));
  process.exit(process.exitCode ?? 0);
}
