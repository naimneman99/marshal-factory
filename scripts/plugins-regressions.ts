import "./test-guard";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { inArray } from "drizzle-orm";
import { z } from "zod";
import type { IntentRow } from "../db/schema";
import type { RunnerContext } from "../runner/context";

// The runner's plugin seams: the tick's step scheduler, the intent registry, and the composition
// runner/index.ts makes of factory.plugins.ts.

const { db } = await import("../db/client");
const { intents } = await import("../db/schema");
const { BUILTIN_INTENT_KINDS, INTENT_KINDS, isIntentKind, knownIntentKind } = await import("../lib/intent-kinds");
const { defineIntent, intentRegistry } = await import("../runner/intents");
const { orderSteps, stepScheduler } = await import("../runner/scheduler");
const { loadPlugins } = await import("../runner/plugin");
const { LAUNCH_STEPS } = await import("../runner/steps");
const { createContext } = await import("../runner/context");
const { plugins } = await import("../factory.plugins");

// Ordering: edges first, declaration order for every tie.
const names = (steps: readonly { name: string }[]) => steps.map((s) => s.name);
assert.deepEqual(names(orderSteps([{ name: "b", after: ["a"] }, { name: "a" }, { name: "c" }])), ["a", "b", "c"]);
assert.deepEqual(names(orderSteps([{ name: "x" }, { name: "y" }])), ["x", "y"], "no edges keeps declaration order");
assert.deepEqual(names(orderSteps([{ name: "late", after: ["b"] }, { name: "a" }, { name: "b" }])), ["a", "b", "late"]);
assert.throws(() => orderSteps([{ name: "a", after: ["b"] }, { name: "b", after: ["a"] }]), /a, b wait on each other in a cycle/);
assert.throws(() => orderSteps([{ name: "a", after: ["a"] }]), /cycle/, "a step after itself is a cycle");
assert.throws(() => orderSteps([{ name: "a", after: ["nope"] }]), /step a runs after nope, and no step has that name/);
assert.throws(() => orderSteps([{ name: "a" }, { name: "a" }]), /two steps are named a/);

// Running: each step on its own, a periodic one only when due, a disabled or skipped one not at all.
{
  let now = 0;
  const ran: string[] = [];
  const step = (name: string, extra: object = {}, result: () => unknown = () => name) => ({
    name,
    ...extra,
    run: async (ctx: { tag: string }) => {
      ran.push(`${ctx.tag}:${name}`);
      now += 10;
      return result();
    },
  });
  let enabled = false;
  const scheduler = stepScheduler(
    [
      step("first"),
      { name: "broken", run: async () => { throw new Error("source down"); } },
      step("hourly", { every: 1_000 }),
      step("optional", { enabled: () => enabled }),
      step("quiet", {}, () => undefined),
      step("last", { after: ["hourly"] }),
    ],
    { tag: "ctx" },
    () => now,
  );
  assert.deepEqual(scheduler.order, ["first", "broken", "hourly", "optional", "quiet", "last"]);
  const first = await scheduler.run();
  assert.deepEqual(first.results, { first: "first", broken: { error: "source down" }, last: "last" }, "a failure is a result; hourly is not due yet");
  assert.deepEqual(first.stepsMs, { first: 10, broken: 0, quiet: 10, last: 10 }, "timed per step that ran, quiet included; the not-due hourly is left out");
  assert.deepEqual(ran, ["ctx:first", "ctx:quiet", "ctx:last"], "the context reaches every step");
  now = 1_000;
  enabled = true;
  const due = await scheduler.run({ skip: ["first"] });
  assert.deepEqual(Object.keys(due.results), ["broken", "hourly", "optional", "last"], "due after its period, skipped and undefined results left out");
  assert.deepEqual(Object.keys(due.stepsMs), ["broken", "hourly", "optional", "quiet", "last"], "one time per step that ran");
  now = 1_500;
  const again = await scheduler.run();
  assert.equal(again.results.hourly, undefined, "not again within the period");
  assert.ok(!("hourly" in again.stepsMs), "a step that is not due has no time");
  await assert.rejects(scheduler.run({ skip: ["nope"] }), /no step nope to skip/);
}

// The built-in tick resolves to the order it has always run in.
const runner = loadPlugins(plugins, (await createContext(() => {})) as RunnerContext);
assert.deepEqual(runner.tick.order, [
  "outbox",
  "version",
  "backlog",
  "claimed",
  "resumed",
  "stopsReconciled",
  "stopsDelivered",
  "pullRequests",
  "demos",
  "latePullRequests",
  "reconciled",
  "settledReconciled",
  "mergeDecisions",
  "mainWatched",
  "untracked",
  "watched",
  "usageResumed",
  "sandboxes",
  "stopsConfirmed",
  "pairingsExpired",
  "synced",
  "baseImage",
  "launched",
  "announced",
  "digest",
  "cleaned",
  "labels",
]);
for (const name of LAUNCH_STEPS) assert.ok(runner.tick.order.includes(name), `the startup reconcile skips ${name}, a real step`);
// The edges alone keep each documented reason, whatever order the steps are declared in.
{
  const steps = plugins.flatMap((plugin) => ("steps" in plugin ? plugin.steps : []));
  const reversed = names(orderSteps([...steps].reverse()));
  const before = (a: string, b: string) => assert.ok(reversed.indexOf(a) < reversed.indexOf(b), `${a} before ${b}`);
  for (const name of reversed.filter((n) => !["outbox", "version", "pairingsExpired", "baseImage", "cleaned", "labels"].includes(n))) before("outbox", name);
  before("version", "claimed");
  before("version", "launched");
  before("stopsReconciled", "stopsDelivered");
  before("pullRequests", "mergeDecisions");
  before("pullRequests", "latePullRequests");
  before("latePullRequests", "mergeDecisions");
  before("watched", "usageResumed");
  before("reconciled", "mergeDecisions");
  before("stopsDelivered", "sandboxes");
  before("pullRequests", "sandboxes");
  before("sandboxes", "stopsConfirmed");
  before("stopsConfirmed", "launched");
  before("launched", "announced");
}

// Every kind has exactly one handler, with its route and attempts from lib/intent-kinds.ts.
assert.deepEqual([...runner.registry.keys()].sort(), Object.keys(INTENT_KINDS).sort());
for (const [kind, definition] of runner.registry) {
  assert.equal(definition.route, INTENT_KINDS[definition.kind].route, kind);
  assert.equal(definition.attempts, INTENT_KINDS[definition.kind].attempts, kind);
}
const all = [...runner.registry.values()];
assert.throws(() => intentRegistry(all.filter((d) => d.kind !== "stop")), /no handler for intent stop/);
assert.throws(() => intentRegistry([...all, all[0]!]), /intent claim has two handlers/);
assert.throws(() => intentRegistry([...all, { ...all[0]!, kind: "bogus" as never }]), /intent bogus has a handler but is not in lib\/intent-kinds.ts/);

// Writers accept only known kinds.
assert.equal(knownIntentKind("claim"), "claim");
assert.throws(() => knownIntentKind("bogus"), /unknown intent kind "bogus"/);
assert.ok(!isIntentKind("toString") && !isIntentKind("__proto__"), "only own keys are kinds");
assert.ok(Object.keys(BUILTIN_INTENT_KINDS).every(isIntentKind));

// A handler's detail is parsed inside its try, so a malformed detail fails the intent.
{
  const echo = defineIntent({ kind: "close_job", detail: z.object({ reason: z.string() }), handle: async (intent) => ({ reason: intent.detail.reason }) });
  const row = (detail: string | null) => ({ id: "x", kind: "close_job", detail }) as IntentRow;
  const ctx = {} as RunnerContext;
  assert.deepEqual(await echo.run(row('{"reason":"done"}'), ctx), { reason: "done" });
  await assert.rejects(echo.run(row("not json"), ctx), SyntaxError);
  await assert.rejects(echo.run(row('{"reason":1}'), ctx), z.ZodError);
  const raw = defineIntent({ kind: "stop", handle: async (intent) => ({ detail: intent.detail }) });
  assert.deepEqual(await raw.run(row("why"), ctx), { detail: "why" }, "without a schema the handler gets the text");
}

// The dispatcher queues known kinds and leaves a kind it has no handler for to another runner.
{
  const queued: string[] = [];
  const ctx = {
    machine: { id: `plugins-${randomUUID()}` },
    hasPush: () => false,
    interactive: async (name: string) => void queued.push(name),
  } as unknown as RunnerContext;
  const known = `plugins:${randomUUID()}`;
  const unknown = `plugins:${randomUUID()}`;
  await db.insert(intents).values([
    { id: known, kind: "claim", created_at: new Date() },
    // Text now, so a newer checkout's kind can sit in the table; this runner must not choke on it.
    { id: unknown, kind: "from_a_newer_checkout" as never, created_at: new Date() },
  ]);
  const { takeIntents } = loadPlugins(plugins, ctx);
  await takeIntents();
  assert.ok(queued.includes("intent:claim"));
  assert.ok(!queued.some((name) => name.includes("from_a_newer_checkout")));
  await db.delete(intents).where(inArray(intents.id, [known, unknown]));
}

console.log("plugins regressions passed");
process.exit(0);
