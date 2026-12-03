import "./test-guard";
import assert from "node:assert/strict";
import { eq, inArray, like } from "drizzle-orm";

const { db } = await import("../db/client");
const { events, jobs, runs } = await import("../db/schema");
const { linearJob } = await import("./fixtures");
const { jobId } = await import("../lib/sources/shapes");
const { TEST_MACHINE_ID } = await import("../lib/config");
const { eventSchema } = await import("../lib/events");
const { ingest } = await import("../lib/ingest");
const { github } = await import("../lib/github/pulls");
const { runnerEventId } = await import("../lib/stages");
const { adoptLatePullRequests, ingestClient } = await import("../runner/ops");

const stamp = Date.now() % 1_000_000;
const key = (name: string) => `AD${name}-${stamp}`;
const keys: string[] = [];
const row = async (k: string) => (await db.select().from(jobs).where(eq(jobs.key, k)))[0]!;
const hourAgo = new Date(Date.now() - 3_600_000);
const prUrl = (n: number) => `https://github.com/ski043/factory-demo/pull/${stamp}${n}`;

/** A job the watchdog failed an hour ago, as watchdogFail leaves it. */
async function insert(name: string, over: Partial<typeof jobs.$inferInsert>) {
  const k = key(name);
  keys.push(k);
  const external = `adopt-regress-${k}`;
  await db.insert(jobs).values(
    linearJob(external, k, {
      machine_id: TEST_MACHINE_ID,
      stage: "failed",
      stage_at: hourAgo,
      stage_summary: "Watchdog stopped this run: no progress.",
      stage_event_id: runnerEventId("watchdog", external, 1, "implementing"),
      t3_thread_id: `thread-${k}`,
      ...over,
    }),
  );
  return k;
}

ingestClient.post = async (event) => ingest(db, [eventSchema.parse(event)]);
const lookedUp: string[] = [];
const prs = new Map<string, { url: string; state: "open" | "merged" }>();
github.pullRequestForBranch = async (_repo, branch) => {
  lookedUp.push(branch);
  if (branch === `factory/${key("BROKEN")}`) throw new Error("GitHub is down");
  return prs.get(branch) ?? null;
};
const eventsOf = async (k: string) => (await db.select().from(events).where(eq(events.job_key, k))).map((e) => e.event_id).sort();
const stop = { state: "confirmed", requestedAt: hourAgo.toISOString(), by: "owner", reason: "label removed", reopen: false, thread: null, how: null, deliveredAt: null, escalatedAt: null, quietSince: null, checkedAt: null, step: null, settledAt: null, evidence: null, retries: 0 } as const;

try {
  const LATE = await insert("LATE", {});
  const SECOND = await insert("SECOND", { attempt: 2 });
  const MERGED = await insert("MERGED", {});
  const SAME = await insert("SAME", { pr_url: prUrl(4) });
  const STOPPED = await insert("STOPPED", { stop });
  const CLOSED = await insert("CLOSED", { stage_event_id: runnerEventId("closed", "Canceled") });
  const OLD = await insert("OLD", { stage_at: new Date(Date.now() - 8 * 86_400_000) });
  const ELSEWHERE = await insert("ELSEWHERE", { machine_id: "another-machine" });
  const BROKEN = await insert("BROKEN", {});
  prs.set(`factory/${LATE}`, { url: prUrl(1), state: "open" });
  prs.set(`factory/${SECOND}-a2`, { url: prUrl(2), state: "open" });
  prs.set(`factory/${SECOND}`, { url: prUrl(20), state: "open" });
  prs.set(`factory/${MERGED}`, { url: prUrl(3), state: "merged" });
  prs.set(`factory/${SAME}`, { url: prUrl(4), state: "open" });
  for (const k of [STOPPED, CLOSED, OLD, ELSEWHERE]) prs.set(`factory/${k}`, { url: prUrl(9), state: "open" });

  const first = await adoptLatePullRequests({ only: keys });
  assert.ok(!Array.isArray(first), JSON.stringify(first));
  assert.deepEqual(first.done.sort(), [`${LATE}:pr`, `${SECOND}:pr`, `${MERGED}:merged`].sort(), JSON.stringify(first));
  assert.deepEqual(first.errors.map((e) => e.key), [BROKEN], "one job's GitHub failure is reported and holds back no other");

  const late = await row(LATE);
  assert.deepEqual(
    [late.stage, late.pr_url, late.stage_summary, late.attempt],
    ["pr", prUrl(1), `Adopted ${prUrl(1)}, which the thread opened after the run failed.`, 1],
    "an open PR the thread opened after the run failed moves the job to pr",
  );
  assert.match(late.stage_event_id!, /^adopt:/);
  assert.equal(late.merge_assessment, null, "with no assessment, so the merge decision hands it over");
  assert.equal((await row(SECOND)).pr_url, prUrl(2), "the current attempt's branch, not an earlier one's");
  const merged = await row(MERGED);
  assert.deepEqual([merged.stage, merged.pr_url], ["merged", prUrl(3)], "a PR already merged marks the job merged");
  assert.equal((await row(SAME)).stage, "failed", "a PR the job already had when it failed was part of that failure");
  for (const [k, why] of [[STOPPED, "a stopped attempt"], [CLOSED, "an issue closed while it waited"], [OLD, "a failure older than a week"], [ELSEWHERE, "another machine's job"]] as const) {
    assert.equal((await row(k)).stage, "failed", `${why} stays failed`);
  }
  assert.ok(![STOPPED, CLOSED, OLD, ELSEWHERE].some((k) => lookedUp.includes(`factory/${k}`)), "and is not looked up");

  const before = await Promise.all([LATE, MERGED].map(eventsOf));
  const second = await adoptLatePullRequests({ only: keys });
  assert.deepEqual(Array.isArray(second) ? second : second.done, [], "a second pass changes nothing");
  assert.deepEqual(await Promise.all([LATE, MERGED].map(eventsOf)), before, "and posts nothing");

  // The thread's own late pr report applies, with its assessment, unless the owner ended the attempt.
  const REPORT = await insert("REPORT", {});
  const report = (k: string, n: number) =>
    ingest(db, [
      eventSchema.parse({
        eventId: `report-${k}`,
        sessionId: `s-${k}`,
        at: Date.now(),
        kind: "stage",
        stage: "pr",
        summary: "PR is up.",
        prUrl: prUrl(n),
        jobKey: k,
        branch: `factory/${k}`,
        assessment: { recommendation: "merge", interpretation: "Rename the list.", assumptions: [], confidence: { confident: true } },
      }),
    ]);
  assert.deepEqual((await report(REPORT, 5)).refused, []);
  const reported = await row(REPORT);
  assert.deepEqual([reported.stage, reported.pr_url, reported.stage_event_id], ["pr", prUrl(5), `report-${REPORT}`]);
  assert.equal((reported.merge_assessment as { recommendation: string } | null)?.recommendation, "merge", "with its assessment");
  const refused = await report(STOPPED, 6);
  assert.deepEqual(refused.refused.map((r) => r.reason), ["failed -> pr (report) is refused: the owner ended this attempt"]);
  assert.equal((await row(STOPPED)).stage, "failed");

  console.log("adopt regressions passed");
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  if (keys.length > 0) {
    await db.delete(events).where(inArray(events.job_key, keys));
    await db.delete(runs).where(inArray(runs.job_key, keys));
  }
  await db.delete(jobs).where(like(jobs.id, `${jobId("linear", "adopt-regress-")}%`));
  process.exit(process.exitCode ?? 0);
}
