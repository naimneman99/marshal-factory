import { and, eq, inArray } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { z } from "zod";
import * as schema from "@/db/schema";
import { auditLog, backlogIssues, intents, jobs, type AuditRow, type IntentKind, type JobRow } from "@/db/schema";
import { isOwner, type SessionUser } from "@/lib/auth/owner";
import { backlogKind, inInbox, ownerTasks, type CompleteDetail, type QueueDetail } from "@/lib/backlog";
import { knownIntentKind } from "@/lib/intent-kinds";
import type { RepoName } from "@/lib/github/app";
import type { Mergeable, PullsClient } from "@/lib/github/pulls";
import {
  allows,
  followUpIssue,
  inboxKind,
  MAX_FEEDBACK_CHARS,
  MAX_FOLLOW_UP_CHARS,
  MAX_RETRY_NOTE_CHARS,
  type ApproveDetail,
  type CloseDetail,
  type FeedbackDetail,
  type InboxAction,
  type RetryDetail,
} from "@/lib/inbox";
import { mergeDecisionSchema, reviewSummary, type ReviewSummary } from "@/lib/merge-decision";
import { createJob, type NewJobDeps } from "@/lib/new-job";
import { parseJob } from "@/lib/sources";
import type { Job, JobId } from "@/lib/sources/types";

// The inbox's owner-only actions, and run detail's Merge, which records the inbox's approval. Each one checks the owner and that the job still offers the
// action, then records an intent for the job's runner; only dismiss and the answer's comment act
// at once. A request id from the browser keys each intent, so a double submit records it once.
// The browser asks for the intent's outcome until the runner has handled it.

export type InboxDeps = {
  db: NodePgDatabase<typeof schema>;
  user: () => Promise<SessionUser | null | undefined>;
  /** Posts the owner's answer in the job's source; see SourceAdapter.reply. */
  reply: (job: Job, requestId: string, body: string) => Promise<void>;
  /** Files a job the way the panel's New job does. */
  newJob: NewJobDeps;
  now?: () => Date;
};

/** An action done at once has no intent, and may say what it did. */
export type InboxOutcome = { ok: true; intentId: string | null; message?: string } | { ok: false; message: string };

const OWNER_ONLY = "Only the factory owner can act on the inbox.";
const requestIdSchema = z.uuid();

const NOT_OFFERED: Record<InboxAction, string> = {
  answer: "The job is no longer waiting on an answer.",
  approve: "The pull request is no longer waiting on your review.",
  request_changes: "The job is no longer waiting on your review.",
  follow_up: "Only a merge whose revert failed takes a follow-up.",
  close: "The job is no longer waiting on you.",
  dismiss: "Only a failed job or a stop that couldn't be confirmed can be dismissed.",
  retry_stop: "The stop is no longer waiting on you.",
  retry: "Only a failed job can be retried.",
  queue: "The issue is no longer ready to start.",
  mark_done: "The issue no longer waits only on your tasks.",
};

async function ownerJob(deps: InboxDeps, jobId: JobId, action: InboxAction) {
  const user = await deps.user();
  if (!isOwner(user)) return { ok: false, message: OWNER_ONLY } as const;
  const [job] = await deps.db.select().from(jobs).where(eq(jobs.id, jobId));
  if (!job) return { ok: false, message: `No job ${jobId}.` } as const;
  if (!allows(inboxKind(job), action)) return { ok: false, message: NOT_OFFERED[action] } as const;
  return { ok: true, actor: user!.email, job } as const;
}

/** Who asked for an action, and what they said; the audit row is keyed like its intent, so a double submit records one. */
type Asked = { actor: string; action: AuditRow["action"]; detail?: string };

/** One audit row for an owner's action on a job; `result` is null for a request the runner has yet to carry out. */
const auditRow = (job: JobRow, id: string, at: Date, { actor, action, detail }: Asked, result: AuditRow["result"] = null) => ({
  id,
  at,
  actor,
  action,
  job_id: job.id,
  target: job.pr_url ?? job.url,
  head_sha: "",
  result,
  detail: detail?.trim() ? detail.trim().slice(0, 2000) : null,
});

/**
 * Records the intent and, unless the runner audits it itself (an approval, see runner/merge-decision.ts), who asked for it.
 */
async function record(deps: InboxDeps, job: JobRow, kind: IntentKind, requestId: string, detail: object, asked?: Asked): Promise<InboxOutcome> {
  const id = `panel:${kind}:${requestId}`;
  const now = (deps.now ?? (() => new Date()))();
  await deps.db.transaction(async (tx) => {
    await tx.insert(intents).values({ id, kind: knownIntentKind(kind), job_id: job.id, pr_url: job.pr_url, detail: JSON.stringify(detail), created_at: now }).onConflictDoNothing();
    if (asked) await tx.insert(auditLog).values(auditRow(job, id, now, asked)).onConflictDoNothing();
  });
  return { ok: true, intentId: id };
}

const badRequest = (requestId: string) => !requestIdSchema.safeParse(requestId).success;

/** The backlog issue the owner acts on, while its kind still offers the action. */
async function ownerIssue(deps: InboxDeps, issueId: string, action: "queue" | "mark_done") {
  const user = await deps.user();
  if (!isOwner(user)) return { ok: false, message: OWNER_ONLY } as const;
  const [issue] = await deps.db.select().from(backlogIssues).where(eq(backlogIssues.id, issueId));
  if (!issue) return { ok: false, message: "The issue is no longer in the backlog." } as const;
  const kind = backlogKind(issue.blockers);
  if (!inInbox(kind) || !allows(kind, action)) return { ok: false, message: NOT_OFFERED[action] } as const;
  return { ok: true, actor: user!.email, issue } as const;
}

/** Records an intent about a backlog issue for any runner; the issue has no job, so no audit row. */
async function recordIssueIntent(deps: InboxDeps, kind: "queue_issue" | "complete_blocker", requestId: string, detail: QueueDetail | CompleteDetail): Promise<InboxOutcome> {
  const id = `panel:${kind}:${requestId}`;
  const now = (deps.now ?? (() => new Date()))();
  await deps.db.insert(intents).values({ id, kind: knownIntentKind(kind), detail: JSON.stringify(detail), created_at: now }).onConflictDoNothing();
  return { ok: true, intentId: id };
}

/** Asks a runner to queue a backlog issue whose blockers are all done, as adding the factory label would. */
export async function queueIssue(deps: InboxDeps, issueId: string, requestId: string): Promise<InboxOutcome> {
  if (badRequest(requestId)) return { ok: false, message: "The request is not valid." };
  const found = await ownerIssue(deps, issueId, "queue");
  if (!found.ok) return found;
  return recordIssueIntent(deps, "queue_issue", requestId, { actor: found.actor, issueId });
}

/** Asks a runner to close one of the owner tasks blocking a backlog issue as done. */
export async function markBlockerDone(deps: InboxDeps, issueId: string, blockerId: string, requestId: string): Promise<InboxOutcome> {
  if (badRequest(requestId)) return { ok: false, message: "The request is not valid." };
  const found = await ownerIssue(deps, issueId, "mark_done");
  if (!found.ok) return found;
  if (!ownerTasks(found.issue.blockers).some((b) => b.externalId === blockerId)) return { ok: false, message: "That task no longer blocks the issue." };
  return recordIssueIntent(deps, "complete_blocker", requestId, { actor: found.actor, issueId, blockerId });
}

/** Asks the runner to merge the PR at the head the owner reviewed; null merges whatever head it has. */
export async function approveMerge(deps: InboxDeps, jobId: JobId, requestId: string, headSha: string | null): Promise<InboxOutcome> {
  if (badRequest(requestId)) return { ok: false, message: "The request is not valid." };
  const found = await ownerJob(deps, jobId, "approve");
  if (!found.ok) return found;
  return record(deps, found.job, "approve_merge", requestId, { actor: found.actor, headSha, via: "inbox" } satisfies ApproveDetail);
}

/** Why run detail's Merge is not offered on this job, or null when it is. */
function notMergeable(job: JobRow): string | null {
  if (job.stage !== "pr" || !job.pr_url) return "The job is no longer waiting on a pull request.";
  const decision = mergeDecisionSchema.safeParse(job.merge_decision).data;
  if (decision?.merged) return "The factory already merged this pull request.";
  if (decision?.merging) return "The factory is already merging this pull request.";
  return null;
}

/**
 * Run detail's Merge: the same approve_merge intent as the inbox's Approve, for any job in pr the
 * factory is not already merging, pinned to the head the dialog showed. The runner's merge
 * service does the merge; this only records the request.
 */
export async function approveFromRunDetail(deps: InboxDeps, jobId: JobId, requestId: string, headSha: string): Promise<InboxOutcome> {
  if (badRequest(requestId) || !headSha) return { ok: false, message: "The request is not valid." };
  const user = await deps.user();
  if (!isOwner(user)) return { ok: false, message: OWNER_ONLY };
  const [job] = await deps.db.select().from(jobs).where(eq(jobs.id, jobId));
  if (!job) return { ok: false, message: `No job ${jobId}.` };
  const refused = notMergeable(job);
  if (refused) return { ok: false, message: refused };
  return record(deps, job, "approve_merge", requestId, { actor: user!.email, headSha, via: "run_detail" } satisfies ApproveDetail);
}

export type MergeTarget = { title: string; headSha: string; repo: string; mergeable: Mergeable };

/** What run detail's merge dialog shows, read on the server through the App: null for a non-owner or a job with nothing to merge. */
export async function mergeTarget(deps: Pick<InboxDeps, "db" | "user"> & { pulls: Pick<PullsClient, "pullRequest"> }, jobId: JobId): Promise<MergeTarget | null> {
  if (!isOwner(await deps.user())) return null;
  const [job] = await deps.db.select().from(jobs).where(eq(jobs.id, jobId));
  if (!job || notMergeable(job)) return null;
  const pull = await deps.pulls.pullRequest(job.pr_url!);
  if (pull.state !== "open") return null;
  return { title: pull.title, headSha: pull.headSha, repo: job.repo, mergeable: pull.mergeable };
}

const feedbackSchema = z.string().trim().min(1, "Write what should change.").max(MAX_FEEDBACK_CHARS, "The feedback is too long.");

/** Sends the owner's feedback to the job's thread, which goes back to work on the same PR. */
export async function requestChanges(deps: InboxDeps, jobId: JobId, requestId: string, body: string): Promise<InboxOutcome> {
  if (badRequest(requestId)) return { ok: false, message: "The request is not valid." };
  const text = feedbackSchema.safeParse(body);
  if (!text.success) return { ok: false, message: text.error.issues[0]!.message };
  const found = await ownerJob(deps, jobId, "request_changes");
  if (!found.ok) return found;
  const detail: FeedbackDetail = { from: "panel", id: `panel:${requestId}`, actor: found.actor, body: text.data };
  return record(deps, found.job, "request_changes", requestId, detail, { actor: found.actor, action: "changes_requested", detail: text.data });
}

/** Leaves room in the issue's 10,000 characters for the facts the follow-up adds. */
const followUpSchema = z.string().trim().min(1, "Write what the follow-up should fix.").max(MAX_FOLLOW_UP_CHARS, "The follow-up is too long.");

/**
 * Files a new issue to fix main after a merge whose revert failed, with the original job's harness
 * and execution overrides, then takes the item out of the inbox. The merged attempt's worktree is
 * gone, so its thread can't do the fix. The request id keys the issue, so a retry files it once.
 */
export async function fileFollowUp(deps: InboxDeps, jobId: JobId, requestId: string, body: string): Promise<InboxOutcome> {
  if (badRequest(requestId)) return { ok: false, message: "The request is not valid." };
  const text = followUpSchema.safeParse(body);
  if (!text.success) return { ok: false, message: text.error.issues[0]!.message };
  const found = await ownerJob(deps, jobId, "follow_up");
  if (!found.ok) return found;
  const { job } = found;
  const decision = mergeDecisionSchema.safeParse(job.merge_decision).data ?? null;
  const issue = followUpIssue(job, decision, text.data);
  const overrides = job.ticket_overrides;
  // A harness turned off since the original ran falls back to Settings rather than blocking the fix.
  const provider = overrides?.provider && (await deps.newJob.harnesses())?.some((h) => h.id === overrides.provider && h.enabled) ? overrides.provider : undefined;
  // The fix goes to main of the same repo; a repo disabled since then sends it to the default.
  const repo = (await deps.newJob.registry()).some((r) => r.repo === job.repo && r.enabled) ? job.repo : undefined;
  const filed = await createJob(deps.newJob, { ...issue, requestId, provider, execution: overrides?.execution, repo });
  if (!filed.ok) return { ok: false, message: filed.message };
  const now = (deps.now ?? (() => new Date()))();
  await deps.db.update(jobs).set({ dismissed_at: now }).where(eq(jobs.id, job.id));
  await deps.db
    .insert(auditLog)
    .values({
      id: `follow-up:${requestId}`,
      at: now,
      actor: found.actor,
      action: "follow_up_filed",
      job_id: job.id,
      target: filed.url,
      head_sha: decision?.merged?.sha ?? "",
      result: "ok",
      detail: `Filed ${filed.identifier} to fix main after the revert of ${job.key} failed.`,
    })
    .onConflictDoNothing();
  return { ok: true, intentId: null, message: `Filed ${filed.identifier}. The factory picks it up as a new job.` };
}

/** Answers the job's question in its source as a reply, then asks its runner to resume it. */
export async function answerQuestion(deps: InboxDeps, jobId: JobId, requestId: string, body: string): Promise<InboxOutcome> {
  if (badRequest(requestId)) return { ok: false, message: "The request is not valid." };
  const text = feedbackSchema.safeParse(body);
  if (!text.success) return { ok: false, message: "Write an answer." };
  const found = await ownerJob(deps, jobId, "answer");
  if (!found.ok) return found;
  try {
    await deps.reply(parseJob(found.job), requestId, text.data);
  } catch (error) {
    return { ok: false, message: `Could not post the answer: ${error instanceof Error ? error.message : String(error)}` };
  }
  return record(deps, found.job, "answer", requestId, {}, { actor: found.actor, action: "answer_sent", detail: text.data });
}

/** Closes the job's PR and fails the job with the owner's reason. */
export async function closeJob(deps: InboxDeps, jobId: JobId, requestId: string, reason: string): Promise<InboxOutcome> {
  if (badRequest(requestId)) return { ok: false, message: "The request is not valid." };
  if (reason.length > 2000) return { ok: false, message: "The reason is too long." };
  const found = await ownerJob(deps, jobId, "close");
  if (!found.ok) return found;
  return record(deps, found.job, "close_job", requestId, { actor: found.actor, reason: reason.trim() } satisfies CloseDetail, {
    actor: found.actor,
    action: "close_requested",
    detail: reason,
  });
}

/** Asks the job's runner to interrupt the stopped job's threads again and wait for them to settle. */
export async function retryStop(deps: InboxDeps, jobId: JobId, requestId: string): Promise<InboxOutcome> {
  if (badRequest(requestId)) return { ok: false, message: "The request is not valid." };
  const found = await ownerJob(deps, jobId, "retry_stop");
  if (!found.ok) return found;
  return record(deps, found.job, "retry_stop", requestId, { actor: found.actor }, { actor: found.actor, action: "stop_retry_requested" });
}

const retryNoteSchema = z.string().trim().max(MAX_RETRY_NOTE_CHARS, "The note is too long.");

/**
 * Asks the runner to start another attempt of a failed job, the way adding the factory label again
 * does, with an optional note for that attempt. The detail names the failed attempt, so a double
 * click or a replay starts one attempt.
 */
export async function retryFailed(deps: InboxDeps, jobId: JobId, requestId: string, note: string): Promise<InboxOutcome> {
  if (badRequest(requestId)) return { ok: false, message: "The request is not valid." };
  const text = retryNoteSchema.safeParse(note);
  if (!text.success) return { ok: false, message: text.error.issues[0]!.message };
  const found = await ownerJob(deps, jobId, "retry");
  if (!found.ok) return found;
  return record(deps, found.job, "retry_job", requestId, { actor: found.actor, attempt: found.job.attempt, note: text.data } satisfies RetryDetail, {
    actor: found.actor,
    action: "retry_requested",
    detail: text.data,
  });
}

/**
 * Hides a failed job, or an unconfirmed stop the owner checked in T3, from the inbox and changes
 * nothing else; a later failure shows again. Dismissing an unconfirmed stop also lets the label retry the job.
 */
export async function dismissJob(deps: InboxDeps, jobId: JobId): Promise<InboxOutcome> {
  const found = await ownerJob(deps, jobId, "dismiss");
  if (!found.ok) return found;
  const now = (deps.now ?? (() => new Date()))();
  // Keyed by the dismissal's time, so dismissing a newer failure later is audited again.
  await deps.db.transaction(async (tx) => {
    await tx.update(jobs).set({ dismissed_at: now }).where(eq(jobs.id, found.job.id));
    await tx
      .insert(auditLog)
      .values(auditRow(found.job, `dismiss:${found.job.id}:${now.toISOString()}`, now, { actor: found.actor, action: "job_dismissed", detail: found.job.stage_summary ?? undefined }, "ok"))
      .onConflictDoNothing();
  });
  return { ok: true, intentId: null };
}

export type IntentOutcome = { status: "pending" } | { status: "done"; message: string } | { status: "failed"; message: string };

const INBOX_INTENTS = ["approve_merge", "request_changes", "close_job", "answer", "retry_stop", "retry_job", "queue_issue", "complete_blocker"] as const satisfies readonly IntentKind[];

const resultSchema = z.object({
  error: z.string().optional(),
  approval: z.union([z.object({ merged: z.string() }), z.object({ blocked: z.string() }), z.object({ refused: z.string() })]).optional(),
  changes: z.union([z.object({ sent: z.string(), moved: z.boolean() }), z.object({ skipped: z.string() }), z.object({ refused: z.string() })]).optional(),
  close: z.union([z.object({ closed: z.string(), pr: z.string() }), z.object({ refused: z.string() })]).optional(),
  retry: z.union([z.object({ retried: z.string() }), z.object({ refused: z.string() })]).optional(),
  attempt: z.union([z.object({ started: z.number() }), z.object({ refused: z.string() })]).optional(),
  queue: z.union([z.object({ queued: z.string(), claimed: z.boolean() }), z.object({ refused: z.string() })]).optional(),
  complete: z.union([z.object({ completed: z.string(), issue: z.string(), ready: z.boolean() }), z.object({ refused: z.string() })]).optional(),
});

/** What the runner made of an intent: the result it stored, said for the owner. */
export function describeOutcome(kind: (typeof INBOX_INTENTS)[number], raw: string | null): IntentOutcome {
  const result = resultSchema.safeParse(raw ? JSON.parse(raw) : {}).data;
  if (!result) return { status: "failed", message: "The runner's answer could not be read." };
  if (result.error) return { status: "failed", message: `The runner could not do it: ${result.error}` };
  switch (kind) {
    case "approve_merge": {
      const a = result.approval;
      if (!a) break;
      if ("merged" in a) return { status: "done", message: `Merged as ${a.merged.slice(0, 7)}. The factory now watches main.` };
      return { status: "failed", message: "blocked" in a ? `Not merged: ${a.blocked}` : a.refused };
    }
    case "request_changes": {
      const c = result.changes;
      if (!c) break;
      if ("sent" in c) return { status: "done", message: c.moved ? "Sent to the agent. The job is back in implementing." : "Sent to the agent." };
      return "refused" in c ? { status: "failed", message: c.refused } : { status: "done", message: `Nothing sent: ${c.skipped}.` };
    }
    case "close_job": {
      const c = result.close;
      if (!c) break;
      return "closed" in c ? { status: "done", message: c.pr === "closed" ? "Closed the pull request and the job." : "Closed the job." } : { status: "failed", message: c.refused };
    }
    case "answer":
      return { status: "done", message: "Answer sent. The job resumes." };
    case "retry_stop": {
      const r = result.retry;
      if (!r) break;
      return "retried" in r ? { status: "done", message: "Interrupting the agent again; the job says when it stopped." } : { status: "failed", message: r.refused };
    }
    case "retry_job": {
      const a = result.attempt;
      if (!a) break;
      return "started" in a ? { status: "done", message: `Attempt ${a.started} is queued.` } : { status: "failed", message: a.refused };
    }
    case "queue_issue": {
      const q = result.queue;
      if (!q) break;
      if ("refused" in q) return { status: "failed", message: q.refused };
      return { status: "done", message: q.claimed ? `Queued ${q.queued}. The factory picked it up.` : `Queued ${q.queued}. The factory picks it up when a runner has room.` };
    }
    case "complete_blocker": {
      const c = result.complete;
      if (!c) break;
      if ("refused" in c) return { status: "failed", message: c.refused };
      return { status: "done", message: `Marked ${c.completed} done.${c.ready ? ` ${c.issue} is ready to start.` : ""}` };
    }
    default: {
      const never: never = kind;
      throw new Error(`unknown inbox intent ${String(never)}`);
    }
  }
  return { status: "failed", message: "The runner's answer could not be read." };
}

export async function intentOutcome(deps: Pick<InboxDeps, "db" | "user">, intentId: string): Promise<IntentOutcome> {
  if (!isOwner(await deps.user())) return { status: "failed", message: OWNER_ONLY };
  const [intent] = await deps.db
    .select()
    .from(intents)
    .where(and(eq(intents.id, intentId), inArray(intents.kind, [...INBOX_INTENTS])));
  if (!intent || !intent.id.startsWith("panel:")) return { status: "failed", message: "No such request." };
  if (!intent.handled_at) return { status: "pending" };
  return describeOutcome(intent.kind as (typeof INBOX_INTENTS)[number], intent.result);
}

export type ReviewDeps = Pick<InboxDeps, "db" | "user"> & { pulls: Pick<PullsClient, "pullDetail" | "pullFiles" | "checkState" | "bugbotFindings"> };

/**
 * The changed files and Bugbot's findings the inbox shows: what the runner stored with its decision
 * on this report, else read from GitHub here on the server, as when autonomy is off.
 */
export async function inboxReview(deps: ReviewDeps, jobId: JobId): Promise<ReviewSummary | null> {
  if (!isOwner(await deps.user())) return null;
  const [job] = await deps.db.select().from(jobs).where(eq(jobs.id, jobId));
  if (!job?.pr_url || !inboxKind(job)) return null;
  const decision = mergeDecisionSchema.safeParse(job.merge_decision).data;
  if (decision?.review && (decision.stageEventId === job.stage_event_id || decision.merged)) return decision.review;
  const detail = await deps.pulls.pullDetail(job.pr_url);
  const [files, state, findings] = await Promise.all([
    deps.pulls.pullFiles(job.pr_url),
    deps.pulls.checkState(job.repo as RepoName, detail.headSha, { baseRef: detail.baseRef }),
    deps.pulls.bugbotFindings(job.pr_url),
  ]);
  return reviewSummary({ headSha: detail.headSha, files, bugbot: { review: state.bugbot, findings } });
}
