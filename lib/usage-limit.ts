import type { Stage } from "./events";

/**
 * A run that stopped on the harness's usage limit: the stage it was in, when the limit resets,
 * and the waiting event the watchdog moved it with. It applies only while that event is the job's
 * stage event, so a later stage makes it stale without clearing it.
 */
export type UsageLimitRecord = {
  /** ISO time the limit resets, as the notice gave it. */
  resetsAt: string;
  /** The stage the run was in when it hit the limit; the resume moves it back there. */
  stage: Stage;
  /** The stage event that moved the job to waiting for the limit. */
  eventId: string;
  /** The thread's notice, as it read. */
  notice: string;
  /** When the runner sent the thread on after the reset; set before the send, so a re-tick never sends twice. */
  resumedAt?: string;
};

/** The job's usage-limit wait while it is the reason the job waits; null once a later stage replaced it. */
export function activeUsageLimit(job: { stage: Stage; stage_event_id: string | null; usage_limit: UsageLimitRecord | null }): UsageLimitRecord | null {
  const limit = job.usage_limit;
  return job.stage === "waiting" && limit && limit.eventId === job.stage_event_id ? limit : null;
}
