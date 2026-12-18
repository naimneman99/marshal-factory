import "./test-guard";
import assert from "node:assert/strict";
import { eq, inArray } from "drizzle-orm";

const { db } = await import("../db/client");
const { agents, events, jobPlaygrounds, jobs, runs, spendSlices } = await import("../db/schema");
const { ingest } = await import("../lib/ingest");
const { branchCosts } = await import("../lib/spend");
const { eventSchema } = await import("../lib/events");
const { linearJob } = await import("./fixtures");

const run = `regress-${Date.now()}`;
// Keys no real job can have: a regression must never touch a live job or its runs.
const key = `REGRESS-${Date.now() % 1_000_000}`;
const otherKey = `REGRESSB-${Date.now() % 1_000_000}`;
const t0 = Date.now() - 60_000;
const usage = { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, model: "claude-sonnet-5-5" };
const ev = (n: number, body: Record<string, unknown>) =>
  eventSchema.parse({ sessionId: run, eventId: `${run}-${n}`, ...body });

const jobKey = `REG-${Date.now()}`;
await db.insert(jobs).values(linearJob(run, jobKey, { claimed_at: new Date(t0), updated_at: new Date(t0) }));
const jobRow = async () => (await db.select().from(jobs).where(eq(jobs.key, jobKey)))[0]!;
const runRow = async () => (await db.select().from(runs).where(eq(runs.session_id, run)))[0]!;
const eventRow = async (id: number | string) =>
  (await db.select().from(events).where(eq(events.event_id, typeof id === "number" ? `${run}-${id}` : id)))[0]!;

try {
  await ingest(db, [
    ev(1, { kind: "session_start", at: t0, cwd: "/tmp/x", branch: `factory/${key}`, transcriptPath: "/tmp/x/t.jsonl" }),
    ev(2, { kind: "turn_stop", at: t0 + 10_000, usage }),
    ev(3, { kind: "agent_stop", at: t0 + 11_000, agentId: `${run}-bg`, status: "completed", usage }),
  ]);
  const [r] = await db.select().from(runs).where(eq(runs.session_id, run));
  assert.equal(r.status, "idle", "a background agent finishing after the turn keeps the run idle");
  assert.equal(r.transcript_path, "/tmp/x/t.jsonl", "the run records its transcript path");

  await ingest(db, [
    ev(4, { kind: "agent_stop", at: t0 + 20_000, agentId: `${run}-a`, status: "completed", usage, model: "claude-haiku-5-5" }),
    ev(5, { kind: "agent_launched", at: t0 + 20_100, toolUseId: `${run}-tu`, agentId: `${run}-a` }),
  ]);
  await ingest(db, [
    ev(6, { kind: "agent_start", at: t0 + 15_000, toolUseId: `${run}-tu`, subagentType: "Explore", description: "late", model: "haiku" }),
  ]);
  const [a] = await db.select().from(agents).where(eq(agents.tool_use_id, `${run}-tu`));
  assert.equal(a.model, "claude-haiku-5-5", "a late agent_start keeps the resolved model id");
  assert.equal(a.status, "completed", "a late agent_start keeps the agent completed");

  await ingest(db, [
    ev(7, { kind: "stage", at: t0 + 30_000, stage: "implementing", summary: "red test in", jobKey: key }),
    ev(8, { kind: "stage", at: t0 + 40_000, stage: "pr", summary: "opened", prUrl: "https://github.com/x/y/pull/1" }),
    ev(9, { kind: "turn_stop", at: t0 + 41_000, usage }),
  ]);
  await ingest(db, [
    ev(10, { kind: "stage", at: t0 + 35_000, stage: "verifying", summary: "late" }),
  ]);
  const [s] = await db.select().from(runs).where(eq(runs.session_id, run));
  assert.equal(s.stage, "pr", "a late stage report does not move the stage back");
  assert.equal(s.stage_summary, "opened", "a late stage report keeps the newer summary");
  assert.equal(s.pr_url, "https://github.com/x/y/pull/1");
  assert.equal(s.job_key, key, "the stage report's job key fills a run that had none");
  await ingest(db, [ev(17, { kind: "stage", at: t0 + 30_500, stage: "triage", summary: "s", jobKey: otherKey, branch: `factory/${otherKey}-a2`, sessionId: `${run}-b` })]);
  const [b] = await db.select().from(runs).where(eq(runs.session_id, `${run}-b`));
  assert.equal(b.branch, `factory/${otherKey}-a2`, "a run first seen through a stage report keeps its branch");
  assert.equal(s.status, "idle", "stage reports leave the status alone");

  const bigUsage = { ...usage, input: 1_000_000, output: 2 };
  await ingest(db, [ev(20, { kind: "usage", at: t0 + 42_000, usage: bigUsage })]);
  const spent = async () => (await branchCosts(db, [`factory/${key}`]))[`factory/${key}`]?.usd ?? 0;
  const [u] = await db.select().from(runs).where(eq(runs.session_id, run));
  assert.equal(u.input_tokens, 1_000_000, "a usage snapshot raises the run's tokens mid-turn");
  assert.equal(u.status, "idle", "a usage snapshot leaves the status alone");
  assert.ok((await spent()) >= 2, "the snapshot counts toward the branch's spend, one attempt at the job");

  const subUsage = { ...usage, input: 500_000, model: "claude-sonnet-5-5" };
  const before = await spent();
  await ingest(db, [
    ev(21, { kind: "usage", at: t0 + 43_000, usage: bigUsage, agents: [{ agentId: `${run}-sub`, toolUseId: `${run}-tu-sub`, usage: subUsage }] }),
  ]);
  const [sub] = await db.select().from(agents).where(eq(agents.agent_id, `${run}-sub`));
  assert.equal(sub.status, "running", "a subagent seen only in a usage snapshot stays running");
  assert.equal(sub.tool_use_id, `${run}-tu-sub`, "the snapshot links the agent to its Agent tool call");
  const running = await spent();
  assert.ok(running > before + 0.9, "a running subagent counts toward the job's spend");
  await ingest(db, [
    ev(22, { kind: "agent_stop", at: t0 + 44_000, agentId: `${run}-sub`, status: "completed", usage: subUsage }),
  ]);
  assert.equal(await spent(), running, "its SubagentStop does not count it twice");

  await ingest(db, [
    ev(11, { kind: "stage", at: t0 + 50_000, stage: "waiting", summary: "blocked", question: "Which breakpoint?" }),
  ]);
  const [w] = await db.select().from(runs).where(eq(runs.session_id, run));
  assert.equal(w.question, "Which breakpoint?");
  assert.equal(w.pr_url, "https://github.com/x/y/pull/1", "a later stage without a PR keeps the PR link");

  const allowed = await ingest(db, [
    ev(12, { kind: "session_start", at: t0 + 60_000, cwd: "/tmp/x", branch: `factory/${jobKey}`, t3ThreadId: "thread-1" }),
    ev(13, { kind: "stage", at: t0 + 62_000, stage: "pr", summary: "opened", prUrl: "https://github.com/x/y/pull/2", jobKey }),
  ]);
  const moved = await jobRow();
  assert.equal(moved.stage, "pr", "a stage event with jobKey moves the jobs row");
  assert.deepEqual(allowed.refused, [], "an allowed stage event is not reported as refused");
  assert.equal((await eventRow(13)).refusal, null, "and its stored event carries no refusal");
  assert.equal((await runRow()).stage, "pr", "and the run takes the stage too");
  assert.equal(moved.stage_event_id, `${run}-13`, "the job remembers the event its stage came from");
  await ingest(db, [
    ev(14, { kind: "stage", at: t0 + 61_000, stage: "implementing", summary: "late", jobKey }),
  ]);
  await db.update(jobs).set({ attempt: 2 }).where(eq(jobs.key, jobKey));
  await ingest(db, [
    ev(15, { kind: "stage", at: t0 + 63_000, stage: "failed", summary: "old thread", jobKey, branch: `factory/${jobKey}` }),
    ev(16, { kind: "session_start", at: t0 + 63_500, cwd: "/tmp/x", branch: `factory/${jobKey}`, t3ThreadId: "old" }),
  ]);
  const kept = await jobRow();
  assert.equal(kept.stage, "pr", "a report from an earlier attempt's branch does not move the retry");
  assert.equal(kept.t3_thread_id, "thread-1", "nor does its session start");
  await db.update(jobs).set({ attempt: 1, stage: "failed" }).where(eq(jobs.key, jobKey));
  const failed = await jobRow();
  const runBefore = await runRow();
  const refused = await ingest(db, [
    ev(18, { kind: "stage", at: t0 + 64_000, stage: "verifying", summary: "late", jobKey, branch: `factory/${jobKey}` }),
    { ...ev(19, { kind: "stage", at: t0 + 65_000, stage: "queued", summary: "resumed", jobKey }), eventId: `resume:${run}:c-1` },
    { ...ev(23, { kind: "stage", at: t0 + 66_000, stage: "implementing", summary: "conflict", jobKey }), eventId: `conflict:${run}:h1` },
  ]);
  assert.deepEqual(await jobRow(), failed, "a stage after failed, without a reclaim, leaves the row unchanged");
  assert.deepEqual(await runRow(), runBefore, "a refused stage event leaves the run's stage unchanged too");
  assert.deepEqual(
    refused.refused,
    [
      { eventId: `${run}-18`, reason: "failed -> verifying (report) is not in STAGE_TRANSITIONS" },
      { eventId: `resume:${run}:c-1`, reason: "failed -> queued (resume) is not in STAGE_TRANSITIONS" },
      { eventId: `conflict:${run}:h1`, reason: "failed -> implementing (conflict) is not in STAGE_TRANSITIONS" },
    ],
    "the ingest response lists each refused event with its reason",
  );
  assert.equal((await eventRow(18)).refusal, "failed -> verifying (report) is not in STAGE_TRANSITIONS", "the stored event is marked refused");
  assert.equal((await eventRow(`resume:${run}:c-1`)).refusal, "failed -> queued (resume) is not in STAGE_TRANSITIONS");
  await ingest(db, [
    { ...ev(24, { kind: "stage", at: t0 + 67_000, stage: "merged", summary: "Merged", prUrl: "https://github.com/x/y/pull/2", jobKey }), eventId: `merged:https://github.com/x/y/pull/2:${run}` },
  ]);
  assert.equal((await jobRow()).stage, "merged", "a PR a human merged after the attempt failed still marks the job merged");
  const merged = await jobRow();
  await ingest(db, [{ ...ev(25, { kind: "stage", at: t0 + 68_000, stage: "failed", summary: "late", jobKey }), eventId: `watchdog:${run}:1:x` }]);
  assert.deepEqual(await jobRow(), merged, "merged is final");

  const i = await jobRow();
  assert.equal(i.pr_url, "https://github.com/x/y/pull/2");
  assert.equal(i.t3_thread_id, "thread-1", "session_start on the job branch links the T3 thread");
  assert.equal(i.session_id, run);

  // Spend slices: cumulative per bucket, so replays and a late, smaller reading change nothing.
  const sliceOf = (stage: string, n: number, effort = "medium") => ({ stage, model: "claude-opus-5-5", effort, turns: n, input: n, output: 10 * n, cacheRead: 100 * n, cacheWrite: 20 * n, cacheWrite1h: 15 * n });
  const leadUsage = { input: 5, output: 50, cacheRead: 500, cacheWrite: 100, cacheWrite1h: 75, model: "claude-opus-5-5" };
  const slicedAgent = `${run}-sliced`;
  const snapshot = ev(40, {
    kind: "usage",
    at: t0 + 70_000,
    usage: leadUsage,
    slices: [sliceOf("start", 2), sliceOf("triage", 3)],
    agents: [{ agentId: slicedAgent, toolUseId: `${run}-tu-sliced`, effort: "high", usage: { ...leadUsage, model: "claude-sonnet-5-5" }, slices: [{ ...sliceOf("triage", 4, "high"), model: "claude-sonnet-5-5" }] }],
  });
  await ingest(db, [snapshot]);
  await ingest(db, [{ ...snapshot, eventId: `${run}-40-replay` }]);
  await ingest(db, [ev(41, { kind: "turn_stop", at: t0 + 60_000, usage: { ...leadUsage, cacheWrite1h: 1 }, slices: [sliceOf("start", 1), sliceOf("triage", 1)] })]);
  await ingest(db, [ev(42, { kind: "agent_stop", at: t0 + 71_000, agentId: slicedAgent, status: "completed", usage: leadUsage, slices: [{ ...sliceOf("triage", 5, "high"), model: "claude-sonnet-5-5" }] })]);
  await ingest(db, [ev(43, { kind: "agent_start", at: t0 + 69_000, toolUseId: `${run}-tu-sliced`, subagentType: "Explore", description: "late", effort: "low" })]);
  const sliceRows = await db.select().from(spendSlices).where(eq(spendSlices.session_id, run)).orderBy(spendSlices.agent_id, spendSlices.stage);
  assert.deepEqual(
    sliceRows.map((r) => [r.agent_id, r.stage, r.effort, r.turns, r.input_tokens, r.output_tokens, r.cache_read_tokens, r.cache_write_tokens, r.cache_write_1h_tokens]),
    [
      ["", "start", "medium", 2, 2, 20, 200, 40, 30],
      ["", "triage", "medium", 3, 3, 30, 300, 60, 45],
      [slicedAgent, "triage", "high", 5, 5, 50, 500, 100, 75],
    ],
    "slices upsert per session, agent, stage, model and effort, and only ever rise",
  );
  assert.equal((await runRow()).cache_write_1h_tokens, 75, "the run keeps its largest 1-hour cache writes");
  const [slicedRow] = await db.select().from(agents).where(eq(agents.agent_id, slicedAgent));
  assert.equal(slicedRow!.effort, "high", "an agent keeps the first effort it was seen with");
  assert.equal(slicedRow!.cache_write_1h_tokens, 75);

  const old = eventSchema.safeParse({ sessionId: run, eventId: `${run}-old`, kind: "stage", at: t0, stage: "triage", summary: "s", issueKey: jobKey });
  assert.equal(old.success, false, "a stage event with the old issueKey field is refused");
  assert.match(JSON.stringify(old.error?.issues), /issueKey was renamed to jobKey/, "and the error names jobKey");

  // A playground: stored once under its stage event, its HTML kept out of the event log, no run opened.
  const html = "<!doctype html><title>Try it</title><script>document.title = 'é'</script>";
  const playground = eventSchema.parse({
    sessionId: `${run}-pg`,
    eventId: `playground:${run}-pr`,
    kind: "playground",
    at: t0 + 50_000,
    jobKey,
    stageEventId: `${run}-pr`,
    file: "playground/index.html",
    title: "Try the sort",
    data: Buffer.from(html).toString("base64"),
  });
  assert.equal((await ingest(db, [playground])).inserted, 1);
  assert.equal((await ingest(db, [playground])).inserted, 0, "a redelivered playground changes nothing");
  const playgrounds = await db.select().from(jobPlaygrounds).where(eq(jobPlaygrounds.job_key, jobKey));
  assert.deepEqual(
    playgrounds.map((p) => [p.stage_event_id, p.file, p.title, p.html, p.event_id]),
    [[`${run}-pr`, "playground/index.html", "Try the sort", html, playground.eventId]],
    "the HTML round-trips under its stage event",
  );
  assert.equal(((await eventRow(playground.eventId)).payload as { data: string }).data, "", "the event log keeps no HTML");
  assert.equal((await eventRow(playground.eventId)).job_key, jobKey);
  assert.equal((await db.select().from(runs).where(eq(runs.session_id, `${run}-pg`))).length, 0, "a playground opens no run");
  assert.equal(
    eventSchema.safeParse({ ...playground, data: Buffer.alloc(2_000_003).toString("base64") }).success,
    false,
    "ingest refuses a playground over 2 MB",
  );

  console.log("ingest regressions passed");
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await db.delete(jobs).where(eq(jobs.external_id, run));
  await db.delete(agents).where(eq(agents.session_id, run));
  await db.delete(spendSlices).where(eq(spendSlices.session_id, run));
  await db.delete(runs).where(inArray(runs.session_id, [run, `${run}-b`]));
  await db.delete(events).where(inArray(events.session_id, [run, `${run}-b`, `${run}-pg`]));
  await db.delete(jobPlaygrounds).where(eq(jobPlaygrounds.job_key, jobKey));
  process.exit(process.exitCode ?? 0);
}
