import { activityWriter } from "../lib/activity";
import { errorDetail } from "../lib/error-detail";
import * as ops from "./ops";
import { tickTimer } from "../lib/tick-timer";
import { nothingToWatch } from "./cadence";
import { createBeat, inventoryCollectors, runnerVersion, systemCollectors, thisMachine, writeActivity } from "./heartbeat";
import { launchQueued } from "./launch";
import { pushFromEnv } from "./notify";
import { serialQueue } from "./queue";
import { recheckScheduler } from "./recheck";
import { isolated } from "./reconcile";

export type Log = (event: string, detail?: Record<string, unknown>) => void;

/** One JSON line per event, which is what the runner log is. */
export const log: Log = (event, detail = {}) => console.log(JSON.stringify({ at: new Date().toISOString(), event, ...detail }));

/**
 * What every intent handler, tick step and pass works with: this machine, the serial queue, and the
 * few compositions several of them share. Built once at startup by runner/index.ts.
 */
export async function createContext(log: Log) {
  const machine = await thisMachine();
  const activity = activityWriter({
    write: (value) => writeActivity(machine.id, value),
    onError: (error) => log("activity:error", errorDetail(error)),
  });
  const queue = serialQueue(log, undefined, activity.hooks);
  const { serial, interactive } = queue;
  const version = await runnerVersion(log);

  /**
   * While the database has a migration this checkout lacks, nothing new is claimed or launched; the
   * jobs already here are still watched, stopped and written back until a rollout restarts the runner.
   */
  const held = () => (version.behind() ? { held: "version:behind" } : undefined);

  const logWorktree = (check: Record<string, unknown>) => log("worktree", check);

  /**
   * Write-back for every caller. A job whose source item is gone is logged once and then skipped, and
   * a failing write-back is returned for the log and the timer, never thrown, so the intent or timer
   * pass that asked for it succeeds on its own work.
   */
  async function writeBack() {
    const result = await ops.writeBack();
    for (const { key, reason } of result.gaveUp) log("writeBack:gave-up", { key, reason });
    return result;
  }

  /** Launches what this machine has room for, then tells each source about the jobs it now holds. */
  async function launchAndAnnounce() {
    const launched = held() ?? (await launchQueued(logWorktree));
    const announced = await isolated(ops.announceClaims);
    return announced ? { launched, announced } : { launched };
  }

  const recheck = recheckScheduler({
    settled: ops.pullRequestsSettled,
    check: ops.checkPullRequests,
    enqueue: (name, step) => void serial(name, step),
    schedule: (run, ms) => void setTimeout(run, ms),
    now: Date.now,
  });

  const { tickSeconds, idleTickSeconds } = ops.config.factory;
  const timer = tickTimer({
    idle: nothingToWatch,
    activeMs: tickSeconds * 1000,
    idleMs: idleTickSeconds * 1000,
    onError: (error) => log("cadence:error", errorDetail(error)),
  });

  const beat = createBeat({
    machine,
    heartbeatCollectors: systemCollectors(async () => ({
      max: ops.config.factory.maxInFlight,
      inFlight: await ops.machineInFlight(machine.id),
    }), async () => version.report(), () => timer.everyMs() / 1000),
    inventoryCollectors: inventoryCollectors(),
    inventoryMs: ops.config.factory.inventoryMinutes * 60_000,
    log,
  });

  return {
    machine,
    log,
    queue,
    serial,
    interactive,
    version,
    held,
    logWorktree,
    writeBack,
    launchAndAnnounce,
    recheck,
    beat,
    timer,
    /** Whether this runner holds the VAPID keys, which decides who takes a push-routed intent. */
    hasPush: () => pushFromEnv() !== null,
  };
}

export type RunnerContext = Awaited<ReturnType<typeof createContext>>;
