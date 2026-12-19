import { refreshBacklog } from "./backlog";
import { rebuildBaseImage } from "./base-image";
import { writeDigest } from "./digest";
import { expirePairings } from "./intents/jobs";
import { launchQueued } from "./launch";
import { tickSandboxes } from "./lifecycle";
import { decideMerges } from "./merge-decision";
import { advanceOnboarding } from "./onboarding";
import * as ops from "./ops";
import { flushLocalOutbox } from "./outbox";
import { syncOverrideLabels } from "./overrides";
import { defineStep, type Plugin } from "./plugin";
import { watchMerges } from "./post-merge";
import { confirmStops } from "./stops";
import { inferUntracked } from "./untracked";

// The checks that need no event, every tickSeconds. Claiming is here too because a slot frees up
// without any webhook, and the PR check catches a conflict GitHub settled after a push's recheck.
// Every step that reads the board runs after the outbox, so stage reports a hook or MCP call could
// not deliver reach the board before anything reads it.

/** The tick's own launch; the startup reconcile skips these, since it cleans up before it launches. */
export const LAUNCH_STEPS = ["launched", "announced"];

export const builtinSteps = [
  defineStep({ name: "outbox", run: () => flushLocalOutbox() }),
  defineStep({ name: "version", run: (ctx) => ctx.version.check() }),
  // Every tick, so an issue whose last blocker closed is in the inbox as Ready within one tick.
  defineStep({ name: "backlog", after: ["outbox"], run: () => refreshBacklog() }),
  defineStep({
    name: "claimed",
    // After the version check, so a migration applied since the last tick holds this tick's claims.
    after: ["outbox", "version"],
    run: async (ctx) => ctx.held() ?? ops.claim(),
  }),
  // An answer can land before its question reached the source, and its intent then finds nothing.
  defineStep({ name: "resumed", after: ["outbox"], run: () => ops.resumeAnswered() }),
  // Stops whose webhook never arrived.
  defineStep({ name: "stopsReconciled", after: ["outbox"], run: () => ops.reconcileStops() }),
  defineStep({
    name: "stopsDelivered",
    // After the stop reconcile, so a new stop is messaged this tick.
    after: ["outbox", "stopsReconciled"],
    run: () => ops.deliverStops(),
  }),
  defineStep({ name: "pullRequests", after: ["outbox"], run: () => ops.checkPullRequests() }),
  // A failed job's late PR. After the PR check, which follows a PR the job already had.
  defineStep({ name: "latePullRequests", after: ["outbox", "pullRequests"], run: () => ops.adoptLatePullRequests() }),
  defineStep({ name: "reconciled", after: ["outbox"], run: () => ops.reconcileUsage({ settled: false }) }),
  // A merged or failed job's usage is final, so only a late event changes it.
  defineStep({ name: "settledReconciled", after: ["outbox"], every: 600_000, run: () => ops.reconcileUsage({ settled: true }) }),
  defineStep({
    name: "mergeDecisions",
    // After the PR check, so a merged or conflicting PR has already left pr, and an adopted one is in
    // it; after the usage reconcile, so a run that just opened its PR is decided on its latest cost.
    after: ["outbox", "pullRequests", "latePullRequests", "reconciled"],
    run: () => decideMerges(),
  }),
  defineStep({ name: "mainWatched", after: ["outbox"], run: () => watchMerges() }),
  // Harnesses without hooks report no stage or PR; read them from GitHub and the thread instead.
  defineStep({ name: "untracked", after: ["outbox"], run: () => inferUntracked() }),
  defineStep({ name: "watched", after: ["outbox"], run: () => ops.watchdog() }),
  // After the watchdog, so a thread sent on this tick is not read before its new turn starts.
  defineStep({ name: "usageResumed", after: ["outbox", "watched"], run: () => ops.resumeUsageLimited() }),
  defineStep({
    name: "sandboxes",
    // After the stops and the PR check, so a finished job gives its slot back before this tick's launches.
    after: ["outbox", "stopsDelivered", "pullRequests"],
    run: () => tickSandboxes(),
  }),
  defineStep({
    name: "stopsConfirmed",
    // After teardown, which records a stopped sandbox's end; a confirmed stop frees its capacity before this tick's launches.
    after: ["outbox", "sandboxes"],
    run: () => confirmStops(),
  }),
  defineStep({ name: "pairingsExpired", run: () => expirePairings() }),
  defineStep({ name: "synced", after: ["outbox"], run: (ctx) => ctx.writeBack() }),
  // Starts a rebuild when the pins drifted and returns; the build runs beside the queue.
  defineStep({
    name: "baseImage",
    run: async (ctx) =>
      rebuildBaseImage({
        changed: () => void ctx.beat({ fresh: true }),
        // Queued Modal jobs would otherwise wait for the next tick.
        landed: () => void ctx.serial("launch", ctx.launchAndAnnounce),
      }),
  }),
  defineStep({
    name: "launched",
    // Launches what this machine has room for. After the version check, so a migration applied since
    // the last tick holds this tick's launches; after the sandbox tick and the stop confirmations,
    // which give finished and stopped jobs' slots back first.
    after: ["outbox", "version", "sandboxes", "stopsConfirmed"],
    run: async (ctx) => ctx.held() ?? launchQueued(ctx.logWorktree),
  }),
  defineStep({
    name: "announced",
    // Tells each source about the jobs this machine now holds, the ones just launched included.
    after: ["launched"],
    // It returns nothing on success, so only a failure shows in the log.
    run: () => ops.announceClaims(),
  }),
  // At each of factory.digestHours; reads Linear, never writes to it.
  defineStep({ name: "digest", after: ["outbox"], run: (ctx) => writeDigest({ log: ctx.log }) }),
  // Cleanup only frees disk; the startup reconcile runs it too.
  defineStep({ name: "cleaned", every: 3_600_000, run: () => ops.cleanup() }),
  defineStep({
    name: "labels",
    every: 86_400_000,
    enabled: () => ops.config.factory.syncLinearLabels,
    run: () => syncOverrideLabels(),
  }),
];

export const timer = {
  name: "timer",
  steps: builtinSteps,
  passes: [
    // Its own step, so a snapshot that takes minutes never pushes the tick past its timeout.
    { name: "onboarding", on: ["tick"], run: () => advanceOnboarding() },
    // The daily label sync's first run, at startup rather than a day in.
    { name: "labelSync", on: ["start"], enabled: () => ops.config.factory.syncLinearLabels, run: () => syncOverrideLabels() },
  ],
} satisfies Plugin;
