import assert from "node:assert/strict";

// The runner's activity feed (machines.activity): throttled beside the serial queue, bounded to 30
// lines, and never carrying a secret or an issue's text. Needs no database: the write is a fake.

const { ACTIVITY_LINES, activityWriter } = await import("../lib/activity");
type Activity = import("../lib/activity").Activity;
const { SECRET_NAME } = await import("../lib/notify");
const { serialQueue } = await import("../runner/queue");

const settle = () => new Promise((resolve) => setImmediate(resolve));

/** A clock and timers the test moves by hand, and a write that lands only when the test says so. */
function harness(roundTripMs: number) {
  let clock = 0;
  let timers: { at: number; run: () => void }[] = [];
  const writes: { at: number; activity: Activity }[] = [];
  const errors: unknown[] = [];
  let failNext = false;
  const inFlight: { landsAt: number; land: () => void }[] = [];
  const writer = activityWriter({
    now: () => clock,
    schedule: (run, ms) => void timers.push({ at: clock + ms, run }),
    write: (activity) => {
      writes.push({ at: clock, activity });
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      const fail = failNext;
      failNext = false;
      inFlight.push({ landsAt: clock + roundTripMs, land: () => (fail ? reject(new Error("connection reset")) : resolve()) });
      return promise;
    },
    onError: (error) => void errors.push(error),
  });
  /** Moves the clock to `to`, landing writes and firing timers as they come due. */
  async function advance(to: number) {
    for (;;) {
      await settle();
      const nextTimer = timers.reduce((min, t) => Math.min(min, t.at), Infinity);
      const nextLand = inFlight.reduce((min, w) => Math.min(min, w.landsAt), Infinity);
      const next = Math.min(nextTimer, nextLand);
      if (next > to) break;
      clock = Math.max(clock, next);
      if (nextLand <= nextTimer) inFlight.splice(inFlight.findIndex((w) => w.landsAt === nextLand), 1)[0]!.land();
      else {
        const due = timers.find((t) => t.at === nextTimer)!;
        timers = timers.filter((t) => t !== due);
        due.run();
      }
    }
    clock = to;
    await settle();
  }
  return { writer, writes, errors, advance, failNextWrite: () => void (failNext = true), now: () => clock };
}

{
  // A 186 ms round trip, as from the runner to Neon.
  const { writer, writes, advance } = harness(186);
  writer.hooks.onStart("tick:launch", 2);
  await advance(0);
  assert.equal(writes.length, 1, "the first change is written at once");
  assert.deepEqual([writes[0]!.activity.state, writes[0]!.activity.step, writes[0]!.activity.waiting], ["busy", "tick:launch", 2]);

  await advance(10);
  writer.hooks.onEnd("tick:launch", 10, { ok: true, value: "done" }, 1);
  writer.hooks.onStart("tick:reconcile", 0);
  await advance(999);
  assert.equal(writes.length, 1, "changes while a write is in flight and within the second wait");
  await advance(1_000);
  assert.equal(writes.length, 2, "the trailing write goes out once the second is up");
  assert.equal(writes[1]!.activity.step, "tick:reconcile", "the trailing write carries the newest state");
  assert.deepEqual(writes[1]!.activity.lines.map((l) => l.event), ["tick:launch"]);

  writer.hooks.onEnd("tick:reconcile", 1_090, { ok: true, value: undefined }, 0);
  await advance(10_000);
  assert.equal(writes.length, 3, "the final state is written even though no change follows it");
  assert.deepEqual(writes.at(-1)!.activity, writer.current(), "the row ends on the queue's real state");
  assert.equal(writer.current().state, "idle");
}

{
  // A change every 70 ms for 10 s: one write a second, each change out within 1.5 s.
  const { writer, writes, advance, now } = harness(186);
  const changedAt: number[] = [];
  for (let t = 0; t < 10_000; t += 70) {
    await advance(t);
    writer.hooks.onStart(`tick:step${t}`, 0);
    changedAt.push(now());
  }
  await advance(20_000);
  for (let i = 1; i < writes.length; i++) assert.ok(writes[i]!.at - writes[i - 1]!.at >= 1_000, `writes ${i - 1} and ${i} are a second apart at least`);
  assert.ok(writes.length <= 11, `ten seconds of changes cost ${writes.length} writes`);
  for (const at of changedAt) {
    const published = writes.find((w) => w.at >= at && Date.parse(w.activity.since) >= at);
    assert.ok(published && published.at - at <= 1_500, `the change at ${at} ms is written within 1.5 s`);
  }
  assert.equal(writes.at(-1)!.activity.step, `tick:step${changedAt.at(-1)}`, "the last change is the last write");
}

{
  const { writer, writes, errors, advance, failNextWrite } = harness(50);
  failNextWrite();
  writer.hooks.onStart("intent:stop", 0);
  await advance(100);
  assert.equal(errors.length, 1, "a failed write goes to onError, not up into the queue");
  writer.hooks.onEnd("intent:stop", 80, { ok: true, value: undefined }, 0);
  await advance(2_000);
  assert.equal(writes.length, 2, "the writer keeps writing after a failure");
}

{
  // The writer on the real queue: hooks fire per step, with secrets and issue text in every result and error.
  const issueText = "Customers can't sign in after the password reset email";
  const secret = "LINEAR_API_KEY=lin_api_8f2c DATABASE_URL=postgres://owner:hunter2@db";
  const writer = activityWriter({ write: async () => {}, onError: () => {}, schedule: () => {} });
  const queue = serialQueue(() => {}, 1_000, writer.hooks);
  const steps = Array.from({ length: ACTIVITY_LINES + 10 }, (_, i) =>
    i % 2
      ? queue.serial(`tick:step${i}`, async () => ({ title: issueText, env: secret, token: "GITHUB_TOKEN" }))
      : queue.interactive(`intent:launch`, async () => {
          throw new Error(`${issueText}: ${secret}`);
        }),
  );
  await Promise.all(steps);
  await queue.idle();
  const activity = writer.current();
  assert.equal(activity.lines.length, ACTIVITY_LINES, "the ring keeps 30 lines");
  assert.equal(activity.lines.at(-1)!.event, `tick:step${ACTIVITY_LINES + 9}`, "the newest line is kept and the oldest dropped");
  assert.deepEqual(new Set(activity.lines.map((l) => l.summary)), new Set(["ok", "error"]));
  assert.deepEqual([activity.state, activity.step, activity.waiting], ["idle", null, 0]);
  const written = JSON.stringify(activity);
  assert.doesNotMatch(written, SECRET_NAME, "no secret name reaches the activity row");
  for (const leak of ["hunter2", "lin_api", "postgres://", "sign in", "password"]) assert.ok(!written.toLowerCase().includes(leak), `"${leak}" stays out of the activity row`);
}

{
  // The status bar's view of a runner: offline after two minutes of silence, else busy or counting down to the next tick.
  const { runnerState, idleActivity, stepStarted } = await import("../lib/activity");
  const seen = new Date("2026-12-18T12:00:00Z");
  const at = (s: number) => seen.getTime() + s * 1000;
  const idle = idleActivity(seen);
  const busy = stepStarted(idle, "tick:pullRequests", 2, new Date(at(1)));

  assert.deepEqual(runnerState({ lastSeenAt: seen, activity: idle, tickSeconds: 90 }, at(50)), { kind: "idle", nextTickAt: new Date(at(90)) });
  assert.deepEqual(runnerState({ lastSeenAt: seen, activity: idle, tickSeconds: 60 }, at(100)), { kind: "idle", nextTickAt: new Date(at(120)) }, "a missed beat rolls the countdown to the next tick");
  assert.deepEqual(runnerState({ lastSeenAt: seen, activity: null, tickSeconds: null }, at(10)), { kind: "idle", nextTickAt: null }, "an older runner reports no tick");
  assert.deepEqual(runnerState({ lastSeenAt: seen, activity: busy, tickSeconds: 90 }, at(4)), { kind: "busy", step: "tick:pullRequests", since: new Date(at(1)), waiting: 2 });
  assert.deepEqual(runnerState({ lastSeenAt: seen, activity: busy, tickSeconds: 60 }, at(121)), { kind: "offline", since: seen }, "a busy runner that stops beating reads offline");
  assert.equal(runnerState({ lastSeenAt: seen, activity: idle, tickSeconds: 60 }, at(120)).kind, "idle", "two minutes exactly is still online");
  assert.equal(runnerState({ lastSeenAt: seen, activity: idle, tickSeconds: 120 }, at(150)).kind, "idle", "a slow tick is not offline between beats");
  assert.equal(runnerState({ lastSeenAt: seen, activity: idle, tickSeconds: 90 }, at(125)).kind, "offline", "the default tick reads offline after two minutes");
}

console.log("heartbeat activity regressions passed");
