import type { JobRow } from "../db/schema";
import type { Stage } from "./events";
import { attemptBranch } from "./factory";

// inferred: the runner reads a harness that never reports stages (its PR on GitHub, its settled thread).
// changes: the owner asked for changes on the PR, in the inbox or in a GitHub review.
// budget: posted only by runners from before the budget cap was removed; kept so their events still read.
// usage: the run stopped on the harness's usage limit and waits for the reset, then goes back to the stage it left.
// adopt: a failed job's attempt branch got an open PR after the run failed.
export const RUNNER_CAUSES = ["resume", "conflict", "merged", "watchdog", "budget", "stop", "closed", "reclaim", "inferred", "changes", "usage", "adopt"] as const;
export type RunnerCause = (typeof RUNNER_CAUSES)[number];
export type Cause = "report" | RunnerCause;

export const runnerEventId = (cause: RunnerCause, ...parts: (string | number)[]) => [cause, ...parts].join(":");

export function causeOf(eventId: string): Cause {
  const prefix = eventId.slice(0, eventId.indexOf(":"));
  return (RUNNER_CAUSES as readonly string[]).includes(prefix) ? (prefix as RunnerCause) : "report";
}

const WORKING = ["queued", "triage", "investigating", "implementing", "verifying"] as const;
const REPORTED = ["triage", "investigating", "implementing", "verifying", "pr", "waiting", "failed"] as const;
const FROM_WORKING = { report: REPORTED, watchdog: ["failed"], budget: ["failed"], stop: ["failed"], merged: ["merged"], inferred: ["pr", "waiting"], usage: ["waiting"] } as const;

export const STAGE_TRANSITIONS: { readonly [From in Stage]: { readonly [C in Cause]?: readonly Stage[] } } = {
  queued: FROM_WORKING,
  triage: FROM_WORKING,
  investigating: FROM_WORKING,
  implementing: FROM_WORKING,
  verifying: FROM_WORKING,
  pr: { report: REPORTED, conflict: ["implementing", "failed"], changes: ["implementing"], stop: ["failed"], merged: ["merged"] },
  // watchdog: a usage-limit wait whose thread was gone at the reset.
  waiting: { report: REPORTED, resume: ["queued"], usage: WORKING, closed: ["failed"], stop: ["failed"], watchdog: ["failed"], merged: ["merged"] },
  merged: {},
  // pr: a PR the thread opened after the run failed, by its own report or adopted by the runner; see decideStage for a stopped attempt.
  failed: { reclaim: ["queued"], merged: ["merged"], report: ["pr"], adopt: ["pr"] },
};

export const canTransition = (from: Stage, to: Stage, cause: Cause) =>
  STAGE_TRANSITIONS[from][cause]?.includes(to) ?? false;

export type StageRow = Pick<JobRow, "key" | "stage" | "stage_at" | "attempt" | "stage_event_id" | "stop">;

/** An attempt the owner ended (a stop, or the issue closed while it waited); a late PR never brings it back. */
export const attemptEnded = (row: Pick<StageRow, "stop" | "stage_event_id">) =>
  row.stop !== null || (row.stage_event_id !== null && causeOf(row.stage_event_id) === "closed");

export type StageMove = { stage: Stage; at: Date; eventId: string; branch?: string };

/**
 * What ingest does with a stage event for a claimed job. A skip is ordering or a duplicate, and
 * the run still records the report under its own rules. A refusal is a move the table forbids:
 * neither the job nor the run takes it, and the stored event says why.
 */
export type StageVerdict =
  | { outcome: "apply"; cause: Cause }
  | { outcome: "skip"; cause: Cause; reason: "already applied" | "stale" | "earlier attempt" }
  | { outcome: "refuse"; cause: Cause; reason: string };

export function decideStage(row: StageRow, move: StageMove): StageVerdict {
  const cause = causeOf(move.eventId);
  if (row.stage_event_id === move.eventId) return { outcome: "skip", cause, reason: "already applied" };
  if (row.stage_at && move.at < row.stage_at) return { outcome: "skip", cause, reason: "stale" };
  if (move.branch && move.branch !== attemptBranch(row.key, row.attempt)) return { outcome: "skip", cause, reason: "earlier attempt" };
  if (row.stage === "failed" && move.stage === "pr" && attemptEnded(row)) {
    return { outcome: "refuse", cause, reason: `failed -> pr (${cause}) is refused: the owner ended this attempt` };
  }
  if (!canTransition(row.stage, move.stage, cause)) {
    return { outcome: "refuse", cause, reason: `${row.stage} -> ${move.stage} (${cause}) is not in STAGE_TRANSITIONS` };
  }
  return { outcome: "apply", cause };
}
