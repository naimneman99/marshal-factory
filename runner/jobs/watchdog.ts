import { and, eq, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import { db } from "../../db/client";
import { jobs, runs, type JobRow } from "../../db/schema";
import { attemptBranchSql } from "../../lib/branch-sql";
import { isTracked } from "../../lib/harness";
import { hosts, isHibernated } from "../../lib/host";
import { factoryPlaybook, jobExecution } from "../../lib/playbook";
import { runnerEventId } from "../../lib/stages";
import { readHarnesses } from "../../lib/t3-state";
import { nudgeMessage, watch } from "../../lib/watchdog";
import { config } from "../config";
import { postEvent } from "../ingest-client";
import { threads } from "../threads";
import { IN_FLIGHT, mine } from "./shared";

/** Nudges stuck runs once, then fails them; see lib/watchdog.ts for when a run counts as stuck. */
export async function watchdog() {
  const working = await db
    .select({
      job: jobs,
      // Only the current attempt's runs: an earlier attempt's thread must not keep a retry looking alive.
      lastEventAt: sql<Date | null>`(select max(${runs.last_event_at}) from ${runs} where ${runs.job_key} = ${jobs.key} and ${runs.branch} = ${attemptBranchSql})`.mapWith(
        (v: string | null) => (v ? new Date(v) : null),
      ),
    })
    .from(jobs)
    .where(and(await mine(), inArray(jobs.stage, IN_FLIGHT), or(isNotNull(jobs.t3_thread_id), isNotNull(jobs.session_id))));
  const actions: string[] = [];
  const drivers = harnessDrivers();
  for (const { job, lastEventAt } of working) {
    // Only pr and waiting jobs hibernate; looking must never wake one.
    if (isHibernated(job)) continue;
    const now = new Date();
    const host = hosts.forJob(job);
    const action = watch(
      {
        stage: job.stage,
        lastEventAt: lastEventAt ?? job.updated_at,
        nudgedAt: job.nudged_at,
        nudgedStage: job.nudged_stage,
        thread: await threads.state(job.t3_thread_id, host),
        tracked: jobTracked(job, drivers),
        now,
      },
      config.factory,
    );
    if (action.kind === "ok") continue;
    if (action.kind === "reset") {
      await db.update(jobs).set({ nudged_at: null, nudged_stage: null }).where(eq(jobs.id, job.id));
      continue;
    }
    if (action.kind === "nudge") {
      const claimed = await db
        .update(jobs)
        .set({ nudged_at: now, nudged_stage: job.stage, updated_at: now })
        .where(
          and(
            eq(jobs.id, job.id),
            eq(jobs.stage, job.stage),
            or(isNull(jobs.nudged_stage), ne(jobs.nudged_stage, job.stage)),
          ),
        )
        .returning({ key: jobs.key });
      if (claimed.length === 0) continue;
      try {
        await threads.send(job.t3_thread_id!, nudgeMessage(job.key, job.stage, action.idleMinutes, factoryPlaybook(jobExecution(job))), host);
      } catch (error) {
        await db
          .update(jobs)
          .set({ nudged_at: job.nudged_at, nudged_stage: job.nudged_stage })
          .where(eq(jobs.id, job.id));
        throw error;
      }
      actions.push(`${job.key}:nudged`);
      continue;
    }
    if (await watchdogFail(job, action.reason, now)) actions.push(`${job.key}:failed`);
  }
  return actions;
}

/** Each harness instance's driver. Tracking depends on the driver, not the instance id: a renamed Claude Code instance still reports. */
export function harnessDrivers() {
  try {
    return new Map(readHarnesses().map((h) => [h.id, h.driver]));
  } catch {
    // Unknown instances fall back to their id, which equals the driver for T3's default instances.
    return new Map<string, string>();
  }
}

export const jobTracked = (job: Pick<JobRow, "provider">, drivers: ReadonlyMap<string, string>) =>
  isTracked(drivers.get(job.provider ?? config.factory.provider) ?? job.provider ?? config.factory.provider);

/** Fails the stage this pass looked at, so a report that landed since then wins; false when one did. */
export async function watchdogFail(job: Pick<JobRow, "id" | "key" | "external_id" | "attempt" | "stage" | "stage_event_id" | "session_id">, reason: string, now = new Date()) {
  const eventId = runnerEventId("watchdog", job.external_id, job.attempt, job.stage_event_id ?? job.stage);
  const summary = `Watchdog stopped this run: ${reason}.`;
  const failed = await db
    .update(jobs)
    .set({ stage: "failed", stage_at: now, stage_summary: summary, question: null, stage_event_id: eventId, updated_at: now })
    .where(
      and(
        eq(jobs.id, job.id),
        eq(jobs.stage, job.stage),
        sql`${jobs.stage_event_id} is not distinct from ${job.stage_event_id}`,
      ),
    )
    .returning({ key: jobs.key });
  if (failed.length === 0) return false;
  await postEvent({
    eventId,
    sessionId: job.session_id ?? runnerEventId("watchdog", job.external_id),
    at: now.getTime(),
    kind: "stage",
    stage: "failed",
    summary,
    jobKey: job.key,
  });
  return true;
}
