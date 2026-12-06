import { z } from "zod";
import type { BacklogIssueRow, JobRow } from "../db/schema";
import { BACKLOG_LABELS, backlogKind, inInbox, ownerTasks } from "./backlog";
import { MERGE_VIAS, mergeDecisionSchema, type MergeDecision } from "./merge-decision";
import { parseStop, stopLine, stopNeedsOwner, stopView } from "./stop";
import { activeUsageLimit } from "./usage-limit";

// The "Needs you" inbox: every job and backlog issue waiting on the owner, in one list. Pure, so
// the panel, its nav badge, the runner and the regressions share the rules.
//   question       the job is waiting on an answer
//   revert_failed  the factory merged it, main went red, and its revert failed
//   handover       its PR is ready for review: the runner handed it over, autonomy is off, or trial would merge
//   brief          the job is held: its repo requires a context pack and the issue lacks part of it (lib/context-pack.ts)
//   failed         the job failed and the owner has not dismissed it; while its stop is on its way the reason says so
//   stop_unconfirmed  the job was stopped but the runner could not confirm its work ended (lib/stop.ts)
//   ready          a backlog issue whose blockers are all done; the owner can queue it (lib/backlog.ts)
//   needs_you      a backlog issue blocked only by owner tasks, which the owner can mark done
// The panel's actions become intents a runner carries out; their detail shapes live here and in lib/backlog.ts.

export const JOB_INBOX_KINDS = ["question", "revert_failed", "stop_unconfirmed", "handover", "brief", "failed"] as const;
export type JobInboxKind = (typeof JOB_INBOX_KINDS)[number];
export const ISSUE_INBOX_KINDS = ["ready", "needs_you"] as const;
export type IssueInboxKind = (typeof ISSUE_INBOX_KINDS)[number];
export const INBOX_KINDS = [...JOB_INBOX_KINDS, ...ISSUE_INBOX_KINDS] as const;
export type InboxKind = (typeof INBOX_KINDS)[number];

export const INBOX_LABELS: Record<InboxKind, string> = {
  question: "Question",
  revert_failed: "Revert failed",
  handover: "Ready for your review",
  brief: "Brief incomplete",
  failed: "Failed",
  stop_unconfirmed: "Stop not confirmed",
  ready: BACKLOG_LABELS.ready,
  needs_you: BACKLOG_LABELS.needs_you,
};

/** Questions, failed reverts and agents that may still run block work or main, so they come first; then what can move forward; failures last. */
const RANK: Record<InboxKind, number> = { question: 0, revert_failed: 0, stop_unconfirmed: 0, handover: 1, brief: 1, ready: 1, needs_you: 1, failed: 2 };

export type InboxJob = Pick<
  JobRow,
  "key" | "stage" | "stage_at" | "stage_event_id" | "updated_at" | "pr_url" | "merge_decision" | "dismissed_at" | "stop" | "execution" | "usage_limit" | "brief_missing"
>;
export type InboxIssue = Pick<BacklogIssueRow, "id" | "key" | "title" | "repo" | "blockers" | "kind_at" | "seen_at">;

export type JobItem<J extends InboxJob = InboxJob> = { kind: JobInboxKind; job: J; decision: MergeDecision | null; at: Date };
export type IssueItem<I extends InboxIssue = InboxIssue> = { kind: IssueInboxKind; issue: I; at: Date };
export type InboxItem<J extends InboxJob = InboxJob, I extends InboxIssue = InboxIssue> = JobItem<J> | IssueItem<I>;

const parseDecision = (value: unknown) => mergeDecisionSchema.safeParse(value).data ?? null;

/** A dismissal hides the failure it saw; one that happened after it shows again. */
export const isDismissed = (job: Pick<JobRow, "dismissed_at" | "stage_at" | "updated_at">) =>
  job.dismissed_at !== null && job.dismissed_at.getTime() >= (job.stage_at ?? job.updated_at).getTime();

/** A PR the factory will not merge on its own; a pending decision or a merge in flight is still the factory's. */
function handedOver(decision: MergeDecision | null) {
  if (!decision) return true;
  if (decision.merging || decision.merged) return false;
  if (decision.autonomy === "off") return true;
  switch (decision.outcome) {
    case "handover":
      return true;
    case "merge":
      return decision.autonomy === "trial";
    case "pending":
      return false;
    default: {
      const never: never = decision.outcome;
      throw new Error(`unknown merge outcome ${String(never)}`);
    }
  }
}

export function inboxKind(job: InboxJob, decision = parseDecision(job.merge_decision)): JobInboxKind | null {
  if (stopNeedsOwner(job.stop, job.dismissed_at)) return "stop_unconfirmed";
  switch (job.stage) {
    case "waiting":
      // A wait for the harness's usage limit ends by itself once it resets.
      return activeUsageLimit(job) ? null : "question";
    case "pr":
      return job.pr_url && handedOver(decision) ? "handover" : null;
    case "merged":
      return decision?.merged && decision.watch?.state === "revert_failed" && !isDismissed(job) ? "revert_failed" : null;
    case "failed":
      return isDismissed(job) ? null : "failed";
    case "queued":
      return job.brief_missing?.length ? "brief" : null;
    case "triage":
    case "investigating":
    case "implementing":
    case "verifying":
      return null;
    default: {
      const never: never = job.stage;
      throw new Error(`unknown stage ${String(never)}`);
    }
  }
}

/** What an item stands for, unique in the inbox: a backlog issue can share its key with its failed job. */
export const itemId = (item: InboxItem) => ("job" in item ? `job:${item.job.key}` : `issue:${item.issue.key}`);

/** Where the inbox opens the item with this id. */
export function itemHref(id: string) {
  const colon = id.indexOf(":");
  return `/inbox?${new URLSearchParams({ [id.slice(0, colon)]: id.slice(colon + 1) })}`;
}

/**
 * Everything waiting on the owner: questions, failed reverts and unconfirmed stops, then handovers
 * and backlog issues that can move, then failures; newest first within each.
 */
export function inboxItems<J extends InboxJob>(jobs: readonly J[]): JobItem<J>[];
export function inboxItems<J extends InboxJob, I extends InboxIssue>(jobs: readonly J[], issues: readonly I[]): InboxItem<J, I>[];
export function inboxItems<J extends InboxJob, I extends InboxIssue>(jobs: readonly J[], issues: readonly I[] = []): InboxItem<J, I>[] {
  const items: InboxItem<J, I>[] = [];
  for (const job of jobs) {
    const decision = parseDecision(job.merge_decision);
    const kind = inboxKind(job, decision);
    const settled = kind === "stop_unconfirmed" ? parseStop(job.stop)?.settledAt : null;
    if (kind) items.push({ kind, job, decision, at: settled ? new Date(settled) : (job.stage_at ?? job.updated_at) });
  }
  for (const issue of issues) {
    const kind = backlogKind(issue.blockers);
    if (inInbox(kind)) items.push({ kind, issue, at: issue.kind_at ?? issue.seen_at });
  }
  const keyOf = (item: InboxItem<J, I>) => ("job" in item ? item.job.key : item.issue.key);
  return items.sort((a, b) => RANK[a.kind] - RANK[b.kind] || b.at.getTime() - a.at.getTime() || keyOf(a).localeCompare(keyOf(b)));
}

const list = (items: readonly string[]) => (items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`);

/** The one line a row gives for why the item is in the inbox. */
export function inboxReason(item: InboxItem<InboxJob & Pick<JobRow, "question" | "stage_summary">>): string {
  if ("issue" in item) {
    const { blockers } = item.issue;
    if (item.kind === "ready") return `${list(blockers.map((b) => b.key))} ${blockers.length === 1 ? "is" : "are"} done, so it can start.`;
    const tasks = ownerTasks(blockers);
    return `Waiting on ${list(tasks.map((t) => `${t.key}${t.assignee?.name ? ` (${t.assignee.name})` : ""}`))}.`;
  }
  const { kind, job, decision } = item;
  switch (kind) {
    case "question":
      return job.question ?? job.stage_summary ?? "The agent is waiting on an answer.";
    case "revert_failed":
      return `Main went red after the merge and the revert failed${decision?.watch?.reason ? `: ${decision.watch.reason}` : "."}`;
    case "handover":
      if (decision?.outcome === "merge" && decision.autonomy === "trial") return "Would merge (trial)";
      return decision?.reasons[0] ?? "Ready for your review";
    case "brief":
      return `The issue's context pack is missing ${list(job.brief_missing ?? [])}. Add ${job.brief_missing?.length === 1 ? "it" : "them"} to the issue (see docs/context-pack.md) and it launches on the next pass.`;
    case "failed": {
      const stop = stopView(job.stop, job.execution === "modal");
      const summary = job.stage_summary ?? "The job failed.";
      return stop?.kind === "stopping" ? `${stopLine(stop)} · ${summary}` : summary;
    }
    case "stop_unconfirmed": {
      const stop = stopView(job.stop, job.execution === "modal");
      return stop?.kind === "unconfirmed" ? stop.reason : "The runner could not confirm that the work stopped.";
    }
    default: {
      const never: never = kind;
      throw new Error(`unknown inbox kind ${String(never)}`);
    }
  }
}

/** The actions each kind offers; the panel shows these and the actions refuse the rest. */
export const INBOX_ACTIONS = {
  question: ["answer"],
  revert_failed: ["follow_up", "dismiss"],
  handover: ["approve", "request_changes", "close"],
  brief: ["close"],
  failed: ["retry", "close", "dismiss"],
  stop_unconfirmed: ["retry_stop", "dismiss"],
  ready: ["queue"],
  needs_you: ["mark_done"],
} as const satisfies Record<InboxKind, readonly InboxAction[]>;
export type InboxAction = "answer" | "approve" | "request_changes" | "follow_up" | "close" | "dismiss" | "retry_stop" | "retry" | "queue" | "mark_done";

export const allows = (kind: InboxKind | null, action: InboxAction) =>
  kind !== null && (INBOX_ACTIONS[kind] as readonly InboxAction[]).includes(action);

export const MAX_FEEDBACK_CHARS = 20_000;
/** A follow-up's text goes into a new issue, whose description holds 10,000 characters with the failure's facts. */
export const MAX_FOLLOW_UP_CHARS = 8_000;

/** A retry's note goes into the next attempt's first message and, where the source takes comments, onto the issue. */
export const MAX_RETRY_NOTE_CHARS = 4_000;

/** A retry_job intent: `attempt` is the failed attempt the owner saw, so a replay after the new attempt started changes nothing. */
export const retryDetailSchema = z.object({ actor: z.string(), attempt: z.number().int().positive(), note: z.string() });
export type RetryDetail = z.infer<typeof retryDetailSchema>;

/** The note as the next attempt's launch message gives it; null when the owner left none or it belongs to another attempt. */
export function ownerNoteSection(job: Pick<JobRow, "attempt" | "attempt_note">): string | null {
  const note = job.attempt_note;
  return note && note.attempt === job.attempt && note.text.trim() ? `## Owner's note for this attempt\n\n${note.text.trim()}` : null;
}

/**
 * An approve_merge intent: the owner, the head they reviewed (null when they saw no head) and
 * where they approved it. Intents recorded before run detail approved through here are the inbox's.
 */
export const approveDetailSchema = z.object({
  actor: z.string(),
  headSha: z.string().nullable(),
  via: z.enum(MERGE_VIAS).exclude(["auto"]).default("inbox"),
});
export type ApproveDetail = z.infer<typeof approveDetailSchema>;

/** A request_changes intent. `id` is the replay key: one per panel request or GitHub review. */
export const feedbackDetailSchema = z.discriminatedUnion("from", [
  z.object({ from: z.literal("panel"), id: z.string(), actor: z.string(), body: z.string() }),
  z.object({
    from: z.literal("github"),
    id: z.string(),
    reviewId: z.number().int(),
    reviewer: z.string(),
    state: z.string(),
    body: z.string(),
    /** The PR's head branch, so a review that lands before the job records its PR still finds the job. */
    branch: z.string().optional(),
  }),
]);
export type FeedbackDetail = z.infer<typeof feedbackDetailSchema>;

export const closeDetailSchema = z.object({ actor: z.string(), reason: z.string() });
export type CloseDetail = z.infer<typeof closeDetailSchema>;

export type ReviewComment = { path: string; line: number | null; body: string };

const quote = (text: string) => text.trim().replace(/^/gm, "> ");

/** The turn a thread gets when the owner, in the panel or on GitHub, asks for changes. */
export function changesMessage({ prUrl, feedback, comments = [] }: { prUrl: string; feedback: FeedbackDetail; comments?: readonly ReviewComment[] }) {
  const who = feedback.from === "github" ? `The reviewer (@${feedback.reviewer} on GitHub)` : "The reviewer";
  return [
    `${who} requested changes on ${prUrl}:`,
    "",
    ...(feedback.body.trim() ? [quote(feedback.body), ""] : []),
    ...(comments.length > 0
      ? ["Comments on the code:", "", ...comments.flatMap((c) => [`- ${c.path}${c.line ? `:${c.line}` : ""}`, quote(c.body).replace(/^/gm, "  "), ""])]
      : []),
    "Update the same branch and PR, then report the PR again with a fresh assessment.",
  ].join("\n");
}

type FollowUpJob = Pick<JobRow, "key" | "url" | "pr_url">;

/**
 * The issue filed to fix main after a factory merge went red and its revert failed. The merged
 * attempt's worktree is gone, so the fix is a new job rather than more turns on the old thread.
 */
export function followUpIssue(job: FollowUpJob, decision: MergeDecision | null, body: string) {
  const watch = decision?.watch;
  const base = decision?.merged?.base ?? "main";
  return {
    title: `Fix ${base}: revert of ${job.key} failed`,
    description: [
      body.trim(),
      "",
      "---",
      "",
      `Main went red after the factory merged ${job.key}${job.pr_url ? ` (${job.pr_url})` : ""}, and the automatic revert failed.`,
      "",
      ...(watch && watch.failed.length > 0 ? [`- Failed checks on ${base}: ${watch.failed.join(", ")}`] : []),
      ...(job.pr_url ? [`- Merged pull request: ${job.pr_url}`] : []),
      ...(decision?.merged ? [`- Merge commit: ${decision.merged.sha}`] : []),
      `- Why the revert failed: ${watch?.reason ?? "not recorded"}`,
      ...(watch?.revertPr ? [`- Revert pull request: ${watch.revertPr}`] : []),
      `- Original issue: ${job.url}`,
    ].join("\n"),
  };
}

/** What the follow-up's text box starts with, for the owner to edit. */
export function followUpHint(job: Pick<JobRow, "key">, decision: MergeDecision | null) {
  const failed = decision?.watch?.failed ?? [];
  const base = decision?.merged?.base ?? "main";
  return `Get ${base} green again after ${job.key}${failed.length > 0 ? `: ${failed.join(", ")} failed` : ""}.`;
}
