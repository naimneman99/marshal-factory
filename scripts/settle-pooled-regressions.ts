import assert from "node:assert/strict";
import { settlePooled } from "../lib/settle-pooled";

// No more than the limit run at once, results keep their order, and a failure stays in its own slot.
let inFlight = 0;
let most = 0;
const results = await settlePooled(
  [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
  3,
  async (n) => {
    most = Math.max(most, ++inFlight);
    await new Promise((resolve) => setTimeout(resolve, 11 - n));
    inFlight--;
    if (n === 4) throw new Error("four");
    return n * 10;
  },
);
assert.equal(most, 3, "at most the limit in flight");
assert.deepEqual(
  results.map((r) =>
    r.status === "fulfilled" ? r.value : (r.reason as Error).message,
  ),
  [10, 20, 30, "four", 50, 60, 70, 80, 90, 100],
);
assert.deepEqual(
  await settlePooled([], 3, async () => 1),
  [],
  "nothing to read, nothing read",
);
console.log("settle-pooled regressions passed");
