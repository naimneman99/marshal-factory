import { and, eq } from "drizzle-orm";
import { db } from "../../db/client";
import { jobs } from "../../db/schema";
import { ensureAwake, WakeDeferredError, type JobHost } from "../../lib/host";
import { factoryPlaybook, jobExecution } from "../../lib/playbook";
import { claimReplies, qaBlock, resumeMessage } from "../../lib/resume";
import { parseJobs, sourceFor } from "../../lib/sources";
import { SOURCE_SHAPES } from "../../lib/sources/shapes";
import { runnerEventId } from "../../lib/stages";
import { postEvent } from "../ingest-client";
import { teardownSandbox } from "../lifecycle";
import { threads } from "../threads";
import { withLocalImages } from "./messages";
import { mine } from "./shared";

const threadAlive = async (threadId: string | null, host: JobHost) => (await threads.state(threadId, host)) !== "gone";

/**
 * Hands answers to waiting questions back to the run that asked. The reply ids are claimed in
 * the database before anything is sent, so a replayed or concurrent pass never delivers twice.
 */
export async function resumeAnswered() {
  const waiting = parseJobs(await db.select().from(jobs).where(and(await mine(), eq(jobs.stage, "waiting"))));
  const resumed: string[] = [];
  for (const job of waiting) {
    const source = sourceFor(job.source);
    const plan = await source.replies(job);
    if (plan.kind === "wait") continue;

    const now = new Date();
    if (plan.kind === "close") {
      const closed = runnerEventId("closed", plan.state);
      await db
        .update(jobs)
        .set({
          stage: "failed",
          stage_at: now,
          stage_summary: `Moved to ${plan.state} in ${SOURCE_SHAPES[job.source].label} while waiting; not resumed.`,
          question: null,
          resume_context: null,
          stage_event_id: closed,
          synced_event_id: closed,
          updated_at: now,
        })
        .where(and(eq(jobs.id, job.id), eq(jobs.stage, "waiting")));
      resumed.push(`${job.key}:closed`);
      continue;
    }

    const replyIds = plan.replies.map((r) => r.id);
    const host = await ensureAwake(job).catch((error: unknown) => {
      if (error instanceof WakeDeferredError) return null;
      throw error;
    });
    if (!host) {
      resumed.push(`${job.key}:wake-deferred`);
      continue;
    }
    const alive = await threadAlive(job.t3_thread_id, host);
    // A fresh thread launches in a fresh sandbox, so the dead one's sandbox, snapshot and slot go
    // first, as they are now: a wake replaced the snapshot with a sandbox and a slot.
    if (!alive) {
      const [current] = await db.select().from(jobs).where(eq(jobs.id, job.id));
      if (current) await teardownSandbox(current);
    }
    // A dead thread is unlinked in the same update that claims the replies, so the relaunch
    // cannot be lost to a later failure in this pass.
    const relaunch = alive ? undefined : qaBlock(plan.question, plan.answer);
    if (!(await claimReplies(db, job.id, replyIds, plan.answer, now, relaunch))) continue;

    if (alive) {
      try {
        await threads.send(job.t3_thread_id!, await withLocalImages(job.source, job.key, resumeMessage(source.describe(job), plan.question, plan.answer, factoryPlaybook(jobExecution(job)))), host);
      } catch (error) {
        await db
          .update(jobs)
          .set({ delivered_reply_ids: job.delivered_reply_ids, answered_at: job.answered_at, answer: job.answer })
          .where(eq(jobs.id, job.id));
        throw error;
      }
    }

    const summary = alive
      ? "Answer received; the thread resumes from triage."
      : "Answer received; a fresh thread will pick it up.";
    await postEvent({
      eventId: runnerEventId("resume", job.external_id, replyIds.join(",")),
      sessionId: job.session_id ?? runnerEventId("resume", job.external_id),
      at: now.getTime(),
      kind: "stage",
      stage: "queued",
      summary,
      answer: plan.answer.slice(0, 4000),
      jobKey: job.key,
    });
    await source.acknowledgeReplies(job, replyIds);
    resumed.push(`${job.key}:${alive ? "sent" : "relaunch"}`);
  }
  return resumed;
}
