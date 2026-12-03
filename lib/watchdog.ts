import type { FactoryLimits } from "./config";
import type { Stage } from "./events";
import { freshUsageLimit } from "./usage-limit";

export type ThreadState = "running" | "stopped" | "gone";

export type WatchInput = {
  stage: Stage;
  lastEventAt: Date;
  nudgedAt: Date | null;
  nudgedStage: Stage | null;
  thread: ThreadState;
  /** The thread's last assistant message; a usage-limit notice there means the run waits for the reset. */
  lastMessage: string | null;
  /** The notice the job already resumed from (resumedNotice); seeing it again is not a new wait. */
  resumedNotice: string | null;
  /** False for a harness that reports no stages, so quiet says nothing about whether it is stuck. */
  tracked: boolean;
  now: Date;
};

export type WatchAction =
  | { kind: "ok" }
  | { kind: "reset" }
  | { kind: "nudge"; idleMinutes: number }
  | { kind: "fail"; reason: string }
  | { kind: "usage_wait"; resetsAt: Date; notice: string };

const minutes = (ms: number) => ms / 60_000;

/**
 * Decides what a working job needs. A run is stuck when it has been quiet past the threshold,
 * or its thread stopped and stayed quiet past a short grace. The first time it gets a nudge; if
 * it is still stuck in the same stage after the second threshold, it fails. An untracked run is
 * only failed when its thread is gone. A thread that stopped on the harness's usage limit, tracked
 * or not, is not stuck: it waits for the reset.
 */
export function watch(input: WatchInput, limits: FactoryLimits): WatchAction {
  const idle = minutes(input.now.getTime() - input.lastEventAt.getTime());
  const nudged = input.nudgedAt !== null && input.nudgedStage === input.stage;

  if (input.thread === "gone") {
    return { kind: "fail", reason: `its T3 thread is gone (stage ${input.stage})` };
  }
  const limit = input.thread === "stopped" ? freshUsageLimit(input.lastMessage, input.now, input.resumedNotice) : null;
  if (limit) return { kind: "usage_wait", ...limit };
  if (!input.tracked) return input.nudgedAt ? { kind: "reset" } : { kind: "ok" };
  const stuck =
    idle >= limits.stuckAfterMinutes ||
    (input.thread === "stopped" && idle >= limits.stoppedGraceMinutes);
  if (!stuck) return input.nudgedAt && !nudged ? { kind: "reset" } : { kind: "ok" };
  if (!nudged) return { kind: "nudge", idleMinutes: Math.round(idle) };

  const sinceNudge = minutes(
    input.now.getTime() - Math.max(input.nudgedAt!.getTime(), input.lastEventAt.getTime()),
  );
  if (sinceNudge < limits.failAfterNudgeMinutes) return { kind: "ok" };
  return {
    kind: "fail",
    reason: `no progress in stage ${input.stage} for ${Math.round(sinceNudge)} min after a watchdog nudge (thread ${input.thread})`,
  };
}

export function nudgeMessage(key: string, stage: Stage, idleMinutes: number, playbook: string) {
  return [
    `Watchdog: factory run ${key} has made no progress for ${idleMinutes} minutes in stage ${stage}.`,
    "",
    `Continue the factory playbook (${playbook}) where you left off. Call report_stage with your current stage now. If you are blocked, report waiting with a concrete question. If you cannot continue, report failed with the reason.`,
  ].join("\n");
}
