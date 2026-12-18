import assert from "node:assert/strict";
import type { RunnerContext } from "../runner/context";

// Runs with no database: the intents query goes to a closed port and fails the way a dropped Neon
// connection does, as Drizzle's "Failed query: ..." with pg's reason only in `cause`.
process.env.DATABASE_URL = "postgres://runner:x@127.0.0.1:1/factory";
// Test mode gives loadConfig its fixed test config, so the suite needs no config file, and a call
// that slips past to a live service throws.
process.env.FACTORY_TEST_BRANCH_ID ??= "error-detail-standalone";

const { log } = await import("../runner/context");
const { serialQueue } = await import("../runner/queue");
const { intentDispatcher } = await import("../runner/intents");
await import("../db/client");
const pool = (globalThis as unknown as { __pgPool: import("pg").Pool }).__pgPool;

type Line = { event: string; error?: string; cause?: { message: string; code?: string | number }[] };
const lines: Line[] = [];
const print = console.log;
console.log = (text: string) => void lines.push(JSON.parse(text));
const unhandled: unknown[] = [];
process.on("unhandledRejection", (reason) => void unhandled.push(reason));

const lineFor = async (event: string) => {
  for (let waited = 0; waited < 5_000; waited += 20) {
    const line = lines.find((l) => l.event === event);
    if (line) return line;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(`no ${event} line; logged ${lines.map((l) => l.event).join(", ")}`);
};

const pgError = (message: string, code: string) => Object.assign(new Error(message), { code });
const failedQuery = () => new Error("Failed query: select 1", { cause: pgError("terminating connection due to administrator command", "57P01") });

try {
  // A step's error line says why the query failed, not only which query.
  const { serial } = serialQueue(log, 50);
  await serial("step", () => Promise.reject(failedQuery()));
  const step = await lineFor("step:error");
  assert.equal(step.error, "Failed query: select 1");
  assert.deepEqual(step.cause, [{ message: "terminating connection due to administrator command", code: "57P01" }]);

  // So does the late error of a step the queue gave up on.
  await serial("slow", () => new Promise((_, reject) => setTimeout(() => reject(failedQuery()), 100)));
  const late = await lineFor("slow:late-error");
  assert.deepEqual(late.cause, [{ message: "terminating connection due to administrator command", code: "57P01" }]);

  // A cause chain that loops is cut off instead of logged forever.
  const looping = new Error("outer");
  looping.cause = looping;
  await serial("loop", () => Promise.reject(looping));
  const loop = await lineFor("loop:error");
  assert.ok(loop.cause && loop.cause.length > 0 && loop.cause.length <= 5, `cause chain capped: ${JSON.stringify(loop.cause)}`);

  // The tick and every realtime snapshot fire takeIntents without awaiting it. Its failed read is
  // logged with pg's reason, and nothing rejects unhandled.
  const ctx = { machine: { id: "machine" }, log, serial, interactive: serial, hasPush: () => false } as unknown as RunnerContext;
  const takeIntents = intentDispatcher(ctx, new Map());
  void takeIntents();
  const take = await lineFor("takeIntents:error");
  assert.match(take.error ?? "", /^Failed query: select "intents"/);
  assert.equal(take.cause?.[0]?.code, "ECONNREFUSED");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(unhandled, [], "no unhandled rejection");

  // A socket that dies under the pool, idle or checked out, is one JSON line, not pg's Client dump.
  const timedOut = () => Object.assign(new Error("connect ETIMEDOUT: connection timed out, read"), { code: "ETIMEDOUT", client: { huge: "x".repeat(10_000) } });
  pool.emit("error", timedOut(), {});
  const idle = await lineFor("db:pool-error");
  assert.deepEqual(Object.keys(idle).sort(), ["at", "code", "error", "event"]);
  assert.equal(idle.error, "connect ETIMEDOUT: connection timed out, read");
  lines.length = 0;
  const { EventEmitter } = await import("node:events");
  const client = new EventEmitter();
  pool.emit("connect", client);
  client.emit("error", timedOut());
  assert.equal((await lineFor("db:pool-error")).error, "connect ETIMEDOUT: connection timed out, read");
} finally {
  console.log = print;
}

console.log("error-detail regressions passed");
process.exit(0);
