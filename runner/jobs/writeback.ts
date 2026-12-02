import { and, asc, eq, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import { db } from "../../db/client";
import { jobs } from "../../db/schema";
import { parseJobs, sourceFor } from "../../lib/sources";
import { SourceGoneError } from "../../lib/sources/types";
import { runnerEventId } from "../../lib/stages";
import { stoppingSql } from "../binding";
import { postEvent } from "../ingest-client";
import { eachJob, mine } from "./shared";

// What the factory tells the outside world about a job's stage: the merge event, and each job's
// new stage written back to its source.

/** A merge goes in as a stage event, so the run, the job, the timeline and the write-back all follow it. */
export async function postMerged(jobKey: string, prUrl: string, sessionId: string) {
  await postEvent({
    eventId: runnerEventId("merged", prUrl, sessionId),
    sessionId,
    at: Date.now(),
    kind: "stage",
    stage: "merged",
    summary: `Merged ${prUrl}`,
    prUrl,
    jobKey,
  });
}

/**
 * Reports each job's new stage to its source. A job no machine holds can still move, as when its PR
 * merges, so every machine writes it back; source writes are keyed on the stage event, so two
 * machines writing the same one converge.
 */
export async function writeBack({ only }: { only?: readonly string[] } = {}) {
  const pending = parseJobs(
    await db
      .select()
      .from(jobs)
      .where(
        and(
          or(await mine(), isNull(jobs.machine_id)),
          isNotNull(jobs.stage_event_id),
          or(isNull(jobs.synced_event_id), ne(jobs.synced_event_id, jobs.stage_event_id)),
          // A stop is written back once it is confirmed or marked unconfirmed, not while it is on its way.
          sql`not ${stoppingSql}`,
          only ? inArray(jobs.key, [...only]) : undefined,
        ),
      )
      .orderBy(asc(jobs.key)),
  );
  const synced: string[] = [];
  const gaveUp: { key: string; reason: string }[] = [];
  const failures = await eachJob(pending, async (job) => {
    const eventId = job.stage_event_id!;
    const settle = () =>
      // Only this event counts as synced; a newer one that landed meanwhile goes next pass.
      db
        .update(jobs)
        .set({ synced_event_id: eventId })
        .where(and(eq(jobs.id, job.id), eq(jobs.stage_event_id, eventId)));
    try {
      const written = await sourceFor(job.source).writeBack(job, { stage: job.stage, eventId });
      await settle();
      if (written) synced.push(`${job.key}:${job.stage}`);
    } catch (error) {
      if (!(error instanceof SourceGoneError)) throw error;
      // Marking the event synced is the give-up record: no column needed, and a later stage event is tried afresh.
      await settle();
      gaveUp.push({ key: job.key, reason: error.message });
    }
  });
  return { synced, gaveUp, errors: failures };
}
