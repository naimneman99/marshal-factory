import { eq } from "drizzle-orm";
import { jobs } from "../../db/schema";
import type { Stage } from "../../lib/events";
import type { Job } from "../../lib/sources/types";
import { thisMachine } from "../heartbeat";

// What every job module shares: which jobs are this machine's, which stages hold a slot, and a
// per-job loop that keeps one job's failure from holding back the rest.

export const mine = async () => eq(jobs.machine_id, (await thisMachine()).id);

/** Stages where a thread is working; waiting, pr, merged and failed free the slot. */
export const IN_FLIGHT: Stage[] = ["queued", "triage", "investigating", "implementing", "verifying"];

/**
 * Runs a source step for each job on its own, so one issue the source refuses (a malformed state, an
 * outage) does not hold back the rest. Returns the failures instead of throwing, so a caller that
 * must not fail on them can report them; the jobs that went through are not redone.
 */
export async function eachJob(list: readonly Job[], step: (job: Job) => Promise<void>) {
  const failed: string[] = [];
  for (const job of list) {
    await step(job).catch((error: unknown) => void failed.push(`${job.key}: ${error instanceof Error ? error.message : String(error)}`));
  }
  return failed;
}
