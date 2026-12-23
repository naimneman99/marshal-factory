import "./test-guard";
import assert from "node:assert/strict";
import { and, eq, inArray, isNull } from "drizzle-orm";

// What keeps the runner on its short tick (runner/cadence.ts), and the online window a slow tick needs.

const { db } = await import("../db/client");
const { intentReceipts, intents, jobs, machines, repoSettings } = await import("../db/schema");
const { jobId } = await import("../lib/sources/shapes");
const { linearJob } = await import("./fixtures");
const { nothingToWatch, QUIET_AFTER_MS } = await import("../runner/cadence");
const { thisMachine } = await import("../runner/heartbeat");
const { closeBroadcast } = await import("../runner/intents");

const ns = `cadence${Date.now() % 1_000_000}`;
const me = (await thisMachine()).id;
const id = jobId("linear", ns);
const old = new Date(Date.now() - QUIET_AFTER_MS - 60_000);

// The branch is a copy of production, whose own open work would keep the runner busy too.
await db.update(intents).set({ handled_at: new Date() }).where(isNull(intents.handled_at));
await db.update(jobs).set({ machine_id: `${ns}-other` }).where(isNull(jobs.machine_id));
await db.update(repoSettings).set({ onboarding_state: null, onboarding_detail: null });

try {
  assert.equal(await nothingToWatch(), true, "no work here");

  await db.insert(jobs).values(linearJob(ns, ns.toUpperCase(), { machine_id: me, stage: "merged", stage_at: old, updated_at: old }));
  const job = async (set: Partial<typeof jobs.$inferInsert>) => {
    await db.update(jobs).set({ stage: "merged", stage_at: old, updated_at: old, machine_id: me, sandbox_id: null, stop: null, stop_event_id: null, t3_thread_id: null, stop_sent_to: null, merge_decision: null, ...set }).where(eq(jobs.id, id));
    return nothingToWatch();
  };
  for (const stage of ["merged", "failed", "pr", "waiting"] as const) assert.equal(await job({ stage }), true, `a job long in ${stage} can wait`);
  for (const stage of ["queued", "triage", "investigating", "implementing", "verifying"] as const) {
    assert.equal(await job({ stage }), false, `a job in ${stage} is watched, however quiet`);
  }
  assert.equal(await job({ stage: "implementing", machine_id: null }), false, "so is one no machine holds yet");
  assert.equal(await job({ stage: "implementing", machine_id: `${ns}-other` }), true, "another machine's job is its own runner's");
  assert.equal(await job({ stage: "pr", stage_at: new Date() }), false, "a job that just moved is watched");
  assert.equal(await job({ updated_at: new Date() }), false, "or was just written");
  assert.equal(await job({ sandbox_id: "sb-1" }), false, "a sandbox still to tear down");
  assert.equal(await job({ stop_event_id: "stop:1", t3_thread_id: "thread-1" }), false, "a stop still owed to its thread");
  assert.equal(await job({ stop: { state: "delivered", requestedAt: old.toISOString() } as never }), false, "a stop not confirmed yet");
  assert.equal(await job({ merge_decision: { watch: { state: "watching" } } as never }), false, "main watched after a merge");
  assert.equal(await job({ merge_decision: { watch: { state: "green" } } as never }), true, "a watch that ended");

  await db.insert(intents).values({ id: ns, kind: "claim", created_at: new Date() });
  assert.equal(await nothingToWatch(), false, "an open intent, such as one waiting for its retry");
  await db.update(intents).set({ handled_at: new Date() }).where(eq(intents.id, ns));
  assert.equal(await nothingToWatch(), true, "a handled one is done");

  await db.insert(repoSettings).values({ repo: `${ns}/app`, updated_at: new Date(), updated_by: "test", onboarding_state: "building" });
  assert.equal(await nothingToWatch(), false, "a repo's image build");
  await db.update(repoSettings).set({ onboarding_state: "ready", onboarding_detail: { run: {} } as never }).where(eq(repoSettings.repo, `${ns}/app`));
  assert.equal(await nothingToWatch(), false, "an onboarding run");
  await db.update(repoSettings).set({ onboarding_detail: {} as never }).where(eq(repoSettings.repo, `${ns}/app`));
  assert.equal(await nothingToWatch(), true, "an onboarded repo");

  // A broadcast waits for every online machine; an idle one last seen ten minutes ago is still online.
  const seen = new Date(Date.now() - 600_000);
  const closes = async (tickSeconds: number | "unknown") => {
    await db.insert(machines).values({ id: ns, name: ns, last_seen_at: seen, heartbeat: { tickSeconds } as never }).onConflictDoUpdate({ target: machines.id, set: { heartbeat: { tickSeconds } as never } });
    await db.update(intents).set({ handled_at: null }).where(eq(intents.id, ns));
    const others = (await db.select({ id: machines.id }).from(machines)).filter((m) => m.id !== ns);
    if (others.length > 0) await db.insert(intentReceipts).values(others.map((m) => ({ intent_id: ns, machine_id: m.id, handled_at: new Date() }))).onConflictDoNothing();
    await closeBroadcast(ns);
    return (await db.select().from(intents).where(and(eq(intents.id, ns), isNull(intents.handled_at)))).length === 0;
  };
  assert.equal(await closes(900), false, "an idle machine's receipt is waited for");
  assert.equal(await closes(90), true, "a machine that missed its short tick is offline");
  assert.equal(await closes("unknown"), true, "one that reports no tick keeps the default window");
} finally {
  await db.delete(intentReceipts).where(eq(intentReceipts.intent_id, ns));
  await db.delete(intents).where(eq(intents.id, ns));
  await db.delete(jobs).where(inArray(jobs.id, [id]));
  await db.delete(machines).where(eq(machines.id, ns));
  await db.delete(repoSettings).where(eq(repoSettings.repo, `${ns}/app`));
}
console.log("cadence regressions passed");
process.exit(0);
