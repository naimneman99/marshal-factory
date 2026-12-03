import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { db } from "../../db/client";
import { jobs } from "../../db/schema";
import { STAGES } from "../../lib/events";
import { hosts, isHibernated } from "../../lib/host";
import { allSources, parseJob, parseJobs, sourceFor } from "../../lib/sources";
import { parseJobId, SOURCE_SHAPES } from "../../lib/sources/shapes";
import type { Job, JobId, JobSource, SourceAdapter } from "../../lib/sources/types";
import { canTransition, runnerEventId } from "../../lib/stages";
import { requestedStop } from "../../lib/stop";
import { isStopped, stopDeliverableSql } from "../binding";
import { postEvent } from "../ingest-client";
import { confirmStops, stopDelivered } from "../stops";
import { threads } from "../threads";
import { mine } from "./shared";

// Recording a stop: the source took the job away (stopJob, or reconcileStops for a missed webhook),
// the job fails at once and the stop message goes to its thread (deliverStops). Confirming that the
// work really ended is runner/stops.ts's part; this module calls into it, never the other way.

const STOPPABLE = STAGES.filter((stage) => canTransition(stage, "failed", "stop"));

/**
 * The source took the job away: the factory label came off, or the issue was canceled or
 * deleted. A run still in flight or waiting is told to stop and marked failed; the source already
 * says what the human wants, so nothing is written back. The stop is recorded on the job and
 * driven to a confirmed end by runner/stops.ts; the job keeps its capacity until then.
 */
export async function stopJob(id: JobId, detail: string) {
  const { source, externalId } = parseJobId(id);
  // Most issue deliveries are about issues the factory never claimed; those need no look at the source.
  const [claimed] = await db.select({ id: jobs.id }).from(jobs).where(eq(jobs.id, id));
  if (!claimed) return "not claimed";
  // A stop intent can come from an unrelated label change; act only if the source really took the job away.
  const check = await sourceFor(source).confirmStop(externalId, detail);
  if (!check.stop) return "still labeled";
  const reopen = check.reopen;

  // A stage report can land between the read and the claim; read again and retry the claim.
  for (let tries = 0; tries < 3; tries++) {
    const [row] = await db.select().from(jobs).where(eq(jobs.id, id));
    if (!row) return "not claimed";
    const job = parseJob(row);
    // Stopped already, perhaps by a retry whose side effects failed: finish them, they are idempotent.
    // A stopped job that merged since is done; only a stop still owed to its thread is left to send.
    if (isStopped(job)) {
      if (job.stage === "failed") return finishStop(job);
      await deliverStops(job.id);
      return "stopped";
    }
    if (!canTransition(job.stage, "failed", "stop")) return "not running";

    const eventId = runnerEventId("stop", job.external_id, job.attempt, job.stage_event_id ?? job.stage);
    const now = new Date();
    const [stopped] = await db
      .update(jobs)
      .set({
        stage: "failed",
        stage_at: now,
        stage_summary: `Stopped: ${detail}.`,
        question: null,
        stage_event_id: eventId,
        synced_event_id: eventId,
        stop_event_id: eventId,
        stop: requestedStop({ at: now, by: SOURCE_SHAPES[job.source].label, reason: detail, reopen }),
        updated_at: now,
      })
      .where(and(eq(jobs.id, id), eq(jobs.stage, job.stage), sql`${jobs.stage_event_id} is not distinct from ${job.stage_event_id}`))
      .returning();
    if (!stopped) continue;
    return finishStop(parseJob(stopped));
  }
  throw new Error("the stage kept changing; the stop is retried");
}

/**
 * The stop is recorded on the job, so it survives whatever happens to the thread binding. The
 * message goes to whichever thread the job is bound to, once per thread: now if it is known,
 * or when a launch, its recovery or the thread's own session start records it. A first look at
 * the thread follows at once, so a job that never had one settles now; the source is reopened
 * when the stop settles (runner/stops.ts).
 */
export async function finishStop(job: Job) {
  await deliverStops(job.id);
  await postEvent({
    eventId: job.stage_event_id,
    sessionId: job.session_id ?? runnerEventId("stop", job.external_id),
    at: job.stage_at!.getTime(),
    kind: "stage",
    stage: "failed",
    summary: job.stage_summary,
    jobKey: job.key,
  });
  await confirmStops({ only: [job.id] });
  return "stopped";
}

/**
 * Sends the stop message to every stopped job's thread that has not had it; claimed per thread.
 * T3 queues it behind a busy thread's turn, so it only asks: runner/stops.ts confirms the work
 * ended and interrupts what does not.
 */
export async function deliverStops(id?: JobId) {
  const due = await db
    .select()
    .from(jobs)
    .where(and(await mine(), stopDeliverableSql, id ? eq(jobs.id, id) : undefined));
  const delivered: string[] = [];
  for (const job of due) {
    const threadId = job.t3_thread_id!;
    const [claimed] = await db
      .update(jobs)
      .set({ stop_sent_to: threadId })
      .where(and(eq(jobs.id, job.id), eq(jobs.t3_thread_id, threadId), sql`${jobs.stop_sent_to} is distinct from ${threadId}`))
      .returning({ key: jobs.key });
    if (!claimed) continue;
    // A hibernated thread settled before its sandbox was snapshotted, and teardown discards it: nothing to stop.
    if (isHibernated(job)) {
      await stopDelivered(job.id, threadId);
      delivered.push(job.key);
      continue;
    }
    const host = hosts.forJob(job);
    try {
      if ((await threads.state(threadId, host)) !== "gone") {
        await threads.send(
          threadId,
          `Stop working on ${job.key}. ${job.stage === "failed" ? job.stage_summary : "The factory stopped this run."} Do not push, do not open or update a PR. End the turn now.`,
          host,
        );
      }
    } catch (error) {
      await db
        .update(jobs)
        .set({ stop_sent_to: job.stop_sent_to })
        .where(and(eq(jobs.id, job.id), eq(jobs.stop_sent_to, threadId)));
      throw error;
    }
    await stopDelivered(job.id, threadId);
    delivered.push(job.key);
  }
  return delivered;
}

/**
 * A missed stop webhook must not leave a run going. Each tick reads every claimed, unfinished
 * job from its source, one query per source, and records a stop through stopJob, the webhook's own
 * path, for any that lost the label, was closed, or is gone. A failed fetch decides nothing for
 * that source's jobs; the other sources still go.
 */
export async function reconcileStops({
  sources = allSources(),
  stop = stopJob,
  only,
}: {
  sources?: readonly SourceAdapter<JobSource>[];
  stop?: (id: JobId, detail: string) => Promise<string>;
  /** Restricts the check to these jobs; the regression script uses it to stay off live ones. */
  only?: JobId[];
} = {}) {
  const stopped: { key: string; reason: string; result: string }[] = [];
  const unknown: string[] = [];
  for (const source of sources) {
    // A job no machine holds yet has no thread, so any machine may record its stop.
    const unfinished = and(eq(jobs.source, source.source), inArray(jobs.stage, STOPPABLE), or(await mine(), isNull(jobs.machine_id)));
    const open = parseJobs(await db.select().from(jobs).where(only ? and(unfinished, inArray(jobs.id, only)) : unfinished));
    if (open.length === 0) continue;
    let wanted: Awaited<ReturnType<typeof source.stopWanted>>;
    try {
      wanted = await source.stopWanted(open);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      unknown.push(sources.length > 1 ? `${source.source}: ${message}` : message);
      continue;
    }
    for (const { job, reason } of wanted) {
      stopped.push({ key: job.key, reason, result: await stop(job.id, reason) });
    }
  }
  return unknown.length === 0 ? stopped : { unknown: unknown.join("; "), ...(stopped.length > 0 && { stopped }) };
}
