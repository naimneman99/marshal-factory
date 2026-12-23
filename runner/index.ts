import { join } from "node:path";

// The factory runner: the only process that touches T3, git and the GitHub API. It reacts to webhook intents
// through Neon Realtime, runs a plain timer for the checks that need no event, and on startup
// reconciles everything it missed while it was down. Every step is idempotent.
//   bun runner/index.ts            run as a daemon (launchd starts it this way)
//   bun runner/index.ts --once     run the startup reconcile once and exit
//
// This file only composes: what the runner does comes from the plugins in factory.plugins.ts.

process.chdir(join(import.meta.dirname, ".."));
process.loadEnvFile(".env.local");

const ops = await import("./ops");
const { createContext, log } = await import("./context");
const { loadPlugins } = await import("./plugin");
const { plugins } = await import("../factory.plugins");
const { LAUNCH_STEPS } = await import("./steps");
const { isolated, reconcile } = await import("./reconcile");
const { baseImageIdle, stopBaseImage } = await import("./base-image");
const { liveUpdates } = await import("./live");
const { errorDetail } = await import("../lib/error-detail");
const { registerPerson } = await import("./person");
const { anchorEvents, checkPlaybookAnchors } = await import("../lib/playbook-anchors");

// A backstop: a stray rejection is logged instead of taking the daemon down.
process.on("unhandledRejection", (reason) => log("unhandledRejection", errorDetail(reason)));
ops.wireHosts();
// A sentence PStack reworded drops the factory playbook's patch at it without a word, so say so at startup.
for (const [event, detail] of anchorEvents(checkPlaybookAnchors())) log(event, detail);
const ctx = await createContext(log);
// Before the startup beat and reconcile, so neither claims or reports anything before the first check.
await isolated(ctx.version.check);
const runner = loadPlugins(plugins, ctx);
const { beat, serial, queue } = ctx;

const startupReconcile = () =>
  reconcile({ tick: async () => (await runner.tick.run({ skip: LAUNCH_STEPS })).results, cleanup: () => ops.cleanup(), launch: ctx.launchAndAnnounce });

// The startup beat marks this machine online at once; the slower inventory waits until the reconcile is done.
// The person goes after the startup beat, which creates the machine row it marks, and before the first claim.
const person = () => serial("person", () => registerPerson(ctx.machine.id, log));

if (process.argv.includes("--once")) {
  await beat({ inventory: false });
  await person();
  await serial("registry", ops.registerCheckouts);
  await serial("reconcile", startupReconcile);
  await runner.queuePasses("once");
  await runner.takeIntents();
  await queue.idle();
  // A rebuild the reconcile started is this run's to finish, with the launch it queues when it lands.
  await baseImageIdle();
  await queue.idle();
  await beat();
  process.exit(0);
}

log("start", { pid: process.pid, tickSeconds: ops.config.factory.tickSeconds, machine: ctx.machine });
await beat({ inventory: false });
// Started here so the runner keeps beating through a long startup; the ticks begin once it is done.
let started = false;
ctx.timer.start(async () => {
  // Beside the queue, so a long step never makes the runner read offline.
  void beat();
  if (!started) return;
  // Each step is its own queue step, so an owner's intent waits for one step, not the whole tick.
  const tick = runner.tick.queued(serial).then(({ results, stepsMs, ms, waitMs }) => log("tick", { ms, waitMs, result: results, stepsMs }));
  const passes = runner.queuePasses("tick");
  // Intents the subscription may not have delivered.
  void runner.takeIntents();
  await Promise.all([tick, passes]);
});
await person();
// Before the first claim, so a fresh install has its checkouts registered and a default repo.
await serial("registry", ops.registerCheckouts);
await serial("reconcile", startupReconcile);
void beat();
await runner.takeIntents();

const realtime = liveUpdates(ctx, () => {
  ctx.timer.soon();
  return runner.takeIntents();
});
await realtime.start();
void runner.queuePasses("start");
started = true;

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => {
    log("stop", { signal });
    realtime.close();
    // A rebuild in flight is ended, not waited for: the next start builds again from the tick.
    void Promise.all([queue.idle(), stopBaseImage()]).finally(() => process.exit(0));
  });
}
