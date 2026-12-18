import { and, asc, eq, gte, inArray, isNotNull, isNull, ne, or } from "drizzle-orm";
import { db } from "../../db/client";
import { jobs } from "../../db/schema";
import { claimConflict, conflictMessage, unclaimedRunsWithPr } from "../../lib/conflicts";
import { attemptBranch } from "../../lib/factory";
import type { RepoName } from "../../lib/github/app";
import { github, GITHUB_READS_AT_ONCE } from "../../lib/github/pulls";
import { ensureAwake, WakeDeferredError } from "../../lib/host";
import { factoryPlaybook, jobExecution } from "../../lib/playbook";
import { settlePooled } from "../../lib/settle-pooled";
import { parseJobs } from "../../lib/sources";
import type { Job } from "../../lib/sources/types";
import { attemptEnded, runnerEventId } from "../../lib/stages";
import { postEvent } from "../ingest-client";
import { threads } from "../threads";
import { mine } from "./shared";
import { postMerged } from "./writeback";

/**
 * Follows every factory PR: a merged one moves its job to merged, and one that conflicts with
 * main while its job sits in pr sends the thread back to merge main. The conflict is handled
 * once per PR head, so a pass never repeats the request while the thread works on it. Each PR is
 * checked on its own: one that fails (an uninstalled repo, a bad URL, a GitHub hiccup) is reported
 * and the next timer pass retries it, while the rest of this pass goes on. A job no machine holds,
 * such as a resume waiting for a fresh thread, has no thread to send back, but its merge counts.
 */
export async function checkPullRequests({ only }: { only?: readonly string[] } = {}) {
  const open = parseJobs(
    await db
      .select()
      .from(jobs)
      .where(and(or(await mine(), isNull(jobs.machine_id)), isNotNull(jobs.pr_url), ne(jobs.stage, "merged"), only ? inArray(jobs.key, [...only]) : undefined))
      .orderBy(asc(jobs.key)),
  );
  const conflicts: string[] = [];
  const errors: { key: string; prUrl: string; error: string }[] = [];
  const each = async (key: string, prUrl: string, step: () => Promise<void>) =>
    step().catch((error: unknown) => void errors.push({ key, prUrl, error: error instanceof Error ? error.message : String(error) }));

  // Each PR is read a few at a time, then acted on in order; a read that failed fails only its own PR.
  const pulls = await settlePooled(open, GITHUB_READS_AT_ONCE, (job) => github.pullRequest(job.pr_url!));
  for (const [i, job] of open.entries()) {
    await each(job.key, job.pr_url!, async () => {
      const pulled = pulls[i]!;
      if (pulled.status === "rejected") throw pulled.reason;
      const pr = pulled.value;
      if (pr.state === "open" && pr.mergeable === "conflicting" && job.stage === "pr" && job.machine_id !== null) {
        if (await sendBackForConflict(job, pr.headSha)) conflicts.push(job.key);
        return;
      }
      if (pr.state === "merged") await postMerged(job.key, job.pr_url!, job.session_id ?? runnerEventId("merged", job.external_id));
    });
  }

  const unclaimed = (await unclaimedRunsWithPr(db)).filter((r) => !only || only.includes(r.job_key!));
  const unclaimedPulls = await settlePooled(unclaimed, GITHUB_READS_AT_ONCE, (run) => github.pullRequest(run.pr_url!));
  for (const [i, run] of unclaimed.entries()) {
    await each(run.job_key!, run.pr_url!, async () => {
      const pulled = unclaimedPulls[i]!;
      if (pulled.status === "rejected") throw pulled.reason;
      if (pulled.value.state === "merged") await postMerged(run.job_key!, run.pr_url!, run.session_id);
    });
  }
  return { conflicts, errors };
}

/** How long after a failure the runner still looks for a PR its thread opened late. */
const ADOPT_WITHIN_MS = 7 * 86_400_000;

/**
 * Moves a failed job to pr when its attempt branch has an open PR the job did not have when it
 * failed, such as one its thread opened after the watchdog gave up on it; the merge decision then
 * takes it like any PR. A merged one marks the job merged. A PR the job already had when it failed
 * was part of that failure, and an attempt the owner ended stays ended. Each job on its own.
 */
export async function adoptLatePullRequests({ now = Date.now(), only }: { now?: number; only?: readonly string[] } = {}) {
  const failed = await db
    .select()
    .from(jobs)
    .where(
      and(
        or(await mine(), isNull(jobs.machine_id)),
        eq(jobs.stage, "failed"),
        isNull(jobs.stop),
        gte(jobs.stage_at, new Date(now - ADOPT_WITHIN_MS)),
        only ? inArray(jobs.key, [...only]) : undefined,
      ),
    )
    .orderBy(asc(jobs.key));
  const done: string[] = [];
  const errors: { key: string; error: string }[] = [];
  for (const job of failed.filter((j) => !attemptEnded(j))) {
    try {
      const pr = await github.pullRequestForBranch(job.repo as RepoName, attemptBranch(job.key, job.attempt));
      if (pr?.state === "merged") {
        await postMerged(job.key, pr.url, job.session_id ?? runnerEventId("merged", job.external_id));
        done.push(`${job.key}:merged`);
      } else if (pr?.state === "open" && pr.url !== job.pr_url) {
        await postEvent({
          eventId: runnerEventId("adopt", job.external_id, job.attempt, job.stage_event_id ?? job.stage),
          sessionId: job.session_id ?? runnerEventId("adopt", job.external_id, job.attempt),
          at: now,
          kind: "stage",
          stage: "pr",
          prUrl: pr.url,
          summary: `Adopted ${pr.url}, which the thread opened after the run failed.`,
          jobKey: job.key,
        });
        done.push(`${job.key}:pr`);
      }
    } catch (error) {
      errors.push({ key: job.key, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return errors.length > 0 ? { done, errors } : done;
}

async function sendBackForConflict(job: Job, head: string) {
  // Handled already: checked before a hibernated job is woken for it.
  if (job.conflict_head === head) return false;
  // Ask T3 first: a CLI error then fails this PR's check before anything is claimed.
  const host = await ensureAwake(job).catch((error: unknown) => {
    if (error instanceof WakeDeferredError) return null;
    throw error;
  });
  if (!host) return false;
  const thread = await threads.state(job.t3_thread_id, host);
  if (!(await claimConflict(db, job.id, head))) return false;
  const release = () => db.update(jobs).set({ conflict_head: job.conflict_head }).where(eq(jobs.id, job.id));

  const now = Date.now();
  const eventId = runnerEventId("conflict", job.external_id, head);
  const sessionId = job.session_id ?? runnerEventId("conflict", job.external_id);
  try {
    if (thread === "gone") {
      await postEvent({
        eventId,
        sessionId,
        at: now,
        kind: "stage",
        stage: "failed",
        summary: `${job.pr_url} conflicts with main and its T3 thread is gone.`,
        jobKey: job.key,
      });
      return true;
    }
    await threads.send(job.t3_thread_id!, conflictMessage(job.key, job.pr_url!, factoryPlaybook(jobExecution(job))), host);
  } catch (error) {
    await release();
    throw error;
  }
  // The thread has the message now; if this event fails, its own reports still move the board.
  await postEvent({
    eventId,
    sessionId,
    at: now,
    kind: "stage",
    stage: "implementing",
    summary: `${job.pr_url} conflicts with main; the thread is merging main into the branch.`,
    jobKey: job.key,
  });
  return true;
}

/** True when GitHub has finished computing mergeability for every open factory PR. */
export async function pullRequestsSettled() {
  const open = await db.select().from(jobs).where(and(await mine(), eq(jobs.stage, "pr"), isNotNull(jobs.pr_url)));
  for (const job of open) {
    if ((await github.pullRequest(job.pr_url!)).mergeable === "unknown") return false;
  }
  return true;
}
