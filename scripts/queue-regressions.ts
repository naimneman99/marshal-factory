import assert from "node:assert/strict";

// The serial queue's two priorities: an owner's action waits for the step in flight, never for the
// rest of the tick.

const { serialQueue } = await import("../runner/queue");
const { stepScheduler } = await import("../runner/scheduler");

// Scaled down from the issue's 1 s steps and an intent at 0.5 s, so the suite stays fast.
const STEP_MS = 100;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

{
  const started: string[] = [];
  const step = (name: string, after?: string[]) => ({
    name,
    after,
    run: async () => {
      started.push(name);
      await sleep(STEP_MS);
      return name;
    },
  });
  // Declared out of order, so only the `after` edges put two before three.
  const tick = stepScheduler([step("one"), step("three", ["two"]), step("two", ["one"])], undefined);
  const lines: { event: string; detail: Record<string, unknown> }[] = [];
  const queue = serialQueue((event, detail) => void lines.push({ event, detail }));

  const ticked = tick.queued(queue.serial);
  await sleep(STEP_MS / 2);
  await queue.interactive("intent:stop", async () => void started.push("intent"));
  assert.deepEqual(started, ["one", "intent"], "the intent starts after the step in flight and before step two");

  const { results, stepsMs } = await ticked;
  assert.deepEqual(started, ["one", "intent", "two", "three"], "the tick's steps still follow their after edges");
  assert.deepEqual(results, { one: "one", two: "two", three: "three" });
  assert.deepEqual(Object.keys(stepsMs), ["one", "two", "three"]);
  const intent = lines.find((l) => l.event === "intent:stop")!.detail;
  assert.ok((intent.waitMs as number) < STEP_MS, `the intent waited for one step at most: ${String(intent.waitMs)}`);
}

console.log("queue regressions passed");
