import { z } from "zod";
import type { SourcePerson } from "./sources/types";

// The backlog: the source's open issues of onboarded repos that nobody has queued yet, with what
// blocks each. The runner refreshes it every tick (runner/backlog.ts) into backlog_issues. Pure, so
// the panel, the runner, notifications and the regressions share the rules.
//   ready      it has blockers and every one is done: the owner can queue it
//   needs_you  every open blocker is an owner task, an issue a person is assigned that is not the factory's
//   blocked    some open blocker is nobody's, or is the factory's own work
//   null       nothing blocks it; it shows on the Backlog page only

/** An issue that blocks a backlog issue, as its source shows it. */
export type Blocker = {
  externalId: string;
  key: string;
  title: string;
  url: string;
  /** The source's name for its state, such as "In Progress". */
  state: string;
  /** True once the blocker is closed (done, canceled or a duplicate); it no longer blocks. */
  done: boolean;
  assignee: SourcePerson | null;
  /** Whether it carries the factory label: the factory works it, not a person. */
  factory: boolean;
};

export const BACKLOG_KINDS = ["ready", "needs_you", "blocked"] as const;
export type BacklogKind = (typeof BACKLOG_KINDS)[number];

export const BACKLOG_LABELS: Record<BacklogKind, string> = { ready: "Ready to start", needs_you: "Needs you first", blocked: "Blocked" };

/** The Backlog page's name for an issue nothing blocks. */
export const NO_BLOCKERS = "No blockers";

const isOwnerTask = (blocker: Blocker) => !blocker.done && blocker.assignee !== null && !blocker.factory;

/** The open blockers a person has to close: assigned to someone, and not labeled for the factory. */
export const ownerTasks = (blockers: readonly Blocker[]) => blockers.filter(isOwnerTask);

export function backlogKind(blockers: readonly Blocker[]): BacklogKind | null {
  if (blockers.length === 0) return null;
  const open = blockers.filter((b) => !b.done);
  if (open.length === 0) return "ready";
  return open.every(isOwnerTask) ? "needs_you" : "blocked";
}

/** The kinds that put an issue in the inbox. */
export const inInbox = (kind: BacklogKind | null): kind is "ready" | "needs_you" => kind === "ready" || kind === "needs_you";

/**
 * When the issue entered the inbox kind it has now: kept while it stays that kind, now when it
 * enters one or switches between them, null outside them. A new value is a new notification.
 */
export function kindSince(before: { kind: BacklogKind | null; at: Date | null } | undefined, kind: BacklogKind | null, now: Date): Date | null {
  if (!inInbox(kind)) return null;
  return before?.kind === kind && before.at ? before.at : now;
}

/** A queue_issue intent: `issueId` is the backlog row the owner queued. */
export const queueDetailSchema = z.object({ actor: z.string(), issueId: z.string() });
export type QueueDetail = z.infer<typeof queueDetailSchema>;

/** A complete_blocker intent: the owner task marked done, on the backlog row whose item listed it. */
export const completeDetailSchema = z.object({ actor: z.string(), issueId: z.string(), blockerId: z.string() });
export type CompleteDetail = z.infer<typeof completeDetailSchema>;
