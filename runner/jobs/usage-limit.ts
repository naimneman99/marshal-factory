import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { db } from "../../db/client";
import { jobs, type JobRow } from "../../db/schema";
import { ensureAwake, WakeDeferredError } from "../../lib/host";
import { factoryPlaybook, jobExecution } from "../../lib/playbook";
import { runnerEventId } from "../../lib/stages";
import { activeUsageLimit, type UsageLimitRecord } from "../../lib/usage-limit";
import { postEvent } from "../ingest-client";
import { threads } from "../threads";
import { mine } from "./shared";
import { watchdogFail } from "./watchdog";

export const usageResumeMessage = (playbook: string) =>
  `Usage limit reset: continue the factory playbook (${playbook}) where you left off and call report_stage with your current stage.`;

/** Writes the wait's record only while that wait is still the job's stage. */
const setLimit = (job: JobRow, limit: UsageLimitRecord, unclaimed = false) =>
  db
    .update(jobs)
    .set({ usage_limit: limit })
    .where(
      and(
        eq(jobs.id, job.id),
        eq(jobs.stage, "waiting"),
        eq(jobs.stage_event_id, limit.eventId),
        unclaimed ? sql`${jobs.usage_limit}->>'resumedAt' is null` : undefined,
      ),
    )
    .returning({ key: jobs.key });

async function resume(job: JobRow, limit: UsageLimitRecord, now: Date): Promise<string | undefined> {
  let resumedAt = limit.resumedAt;
  if (!resumedAt) {
    resumedAt = now.toISOString();
    if ((await setLimit(job, { ...limit, resumedAt }, true)).length === 0) return undefined;
    const release = () => setLimit(job, limit);
    try {
      const host = await ensureAwake(job);
      if ((await threads.state(job.t3_thread_id, host)) === "gone") {
        return (await watchdogFail(job, "the usage limit reset, but its T3 thread is gone", now)) ? "failed" : undefined;
      }
      await threads.send(job.t3_thread_id!, usageResumeMessage(factoryPlaybook(jobExecution(job))), host);
    } catch (error) {
      await release();
      if (error instanceof WakeDeferredError) return "wake-deferred";
      throw error;
    }
  }
  // The thread has the message; a claimed wait still in waiting had this post fail, and gets it again.
  await postEvent({
    eventId: runnerEventId("usage", job.external_id, job.attempt, "resumed", limit.eventId),
    sessionId: job.session_id ?? runnerEventId("usage", job.external_id),
    at: Date.parse(resumedAt),
    kind: "stage",
    stage: limit.stage,
    summary: "Usage limit reset; resumed.",
    jobKey: job.key,
  });
  return "resumed";
}

/**
 * Sends each of this machine's runs that waited out the usage limit on once the limit has reset:
 * the same attempt and thread, back to the stage it left. resumedAt is claimed before the send, so
 * a re-tick never sends twice. Each job on its own, so one T3 or wake failure holds back no other.
 */
export async function resumeUsageLimited({ now = new Date(), only }: { now?: Date; only?: readonly string[] } = {}) {
  const waiting = await db
    .select()
    .from(jobs)
    .where(and(await mine(), eq(jobs.stage, "waiting"), isNotNull(jobs.usage_limit), only ? inArray(jobs.key, [...only]) : undefined));
  const done: string[] = [];
  const errors: { key: string; error: string }[] = [];
  for (const job of waiting) {
    const limit = activeUsageLimit(job);
    if (!limit || Date.parse(limit.resetsAt) > now.getTime()) continue;
    try {
      const outcome = await resume(job, limit, now);
      if (outcome) done.push(`${job.key}:${outcome}`);
    } catch (error) {
      errors.push({ key: job.key, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return errors.length > 0 ? { done, errors } : done;
}
