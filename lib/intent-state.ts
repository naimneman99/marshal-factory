import { z } from "zod";
import type { IntentKind } from "@/db/schema";
import { INTENT_KINDS } from "@/lib/intent-kinds";
import type { IntentFeedRow } from "@/lib/intent-feed";

// Where a request stands, derived from its intent row alone, so every tab that sees the row in the
// live intents feed says the same thing. The runner writes the row (runner/intents.ts): it leases
// the intent, then stores the result; a result with an `error` key is a failed try, which is
// retried at retry_at until the kind's attempts are used up and the intent is closed with the
// error. A broadcast is never leased: it closes once every online machine has a receipt.

export type IntentState =
  | { status: "queued" }
  | { status: "taken"; machineId: string }
  | { status: "done" }
  /** retryAt is null once the runner has given up. */
  | { status: "failed"; error: string; retryAt: Date | null };

type StateColumns = Pick<IntentFeedRow, "kind" | "handled_at" | "leased_by" | "retry_at" | "result">;

function errorOf(result: string | null): string | null {
  if (!result) return null;
  try {
    const parsed: unknown = JSON.parse(result);
    return z.object({ error: z.string() }).safeParse(parsed).data?.error ?? null;
  } catch {
    return null;
  }
}

export function intentState(row: StateColumns): IntentState {
  // A kind from a newer checkout is not in this build's table; it is never a broadcast here.
  if (INTENT_KINDS[row.kind]?.route === "broadcast") return row.handled_at ? { status: "done" } : { status: "queued" };
  const error = errorOf(row.result);
  if (row.handled_at) return error === null ? { status: "done" } : { status: "failed", error, retryAt: null };
  if (row.leased_by) return { status: "taken", machineId: row.leased_by };
  return error === null ? { status: "queued" } : { status: "failed", error, retryAt: row.retry_at };
}

/** Still with a runner: waiting, being worked on, or failed with a retry to come. */
export const isOpen = (row: Pick<IntentFeedRow, "handled_at">) => row.handled_at === null;

export const INBOX_INTENTS = ["approve_merge", "request_changes", "close_job", "answer", "retry_stop", "retry_job", "queue_issue", "complete_blocker", "archive_issue"] as const satisfies readonly IntentKind[];
export type InboxIntentKind = (typeof INBOX_INTENTS)[number];

export const isInboxIntent = (row: Pick<IntentFeedRow, "id" | "kind">): row is typeof row & { kind: InboxIntentKind } =>
  row.id.startsWith("panel:") && (INBOX_INTENTS as readonly string[]).includes(row.kind);

/** An inbox request as the owner reads it: a handled intent can still mean the runner refused. */
export type InboxIntentOutcome =
  | { status: "queued" }
  | { status: "taken"; machineId: string }
  | { status: "done"; message: string }
  | { status: "failed"; message: string; retryAt: Date | null };

export function inboxOutcome(row: StateColumns & { kind: IntentKind }): InboxIntentOutcome {
  const state = intentState(row);
  switch (state.status) {
    case "queued":
    case "taken":
      return state;
    case "failed":
      return { status: "failed", message: `The runner could not do it: ${state.error}`, retryAt: state.retryAt };
    case "done": {
      const described = describeOutcome(row.kind as InboxIntentKind, row.result);
      return described.status === "done" ? described : { ...described, retryAt: null };
    }
    default: {
      const never: never = state;
      throw new Error(`unknown intent state ${JSON.stringify(never)}`);
    }
  }
}

type Described = { status: "done"; message: string } | { status: "failed"; message: string };

const resultSchema = z.object({
  error: z.string().optional(),
  approval: z.union([z.object({ merged: z.string() }), z.object({ blocked: z.string() }), z.object({ refused: z.string() })]).optional(),
  changes: z.union([z.object({ sent: z.string(), moved: z.boolean() }), z.object({ skipped: z.string() }), z.object({ refused: z.string() })]).optional(),
  close: z.union([z.object({ closed: z.string(), pr: z.string() }), z.object({ refused: z.string() })]).optional(),
  retry: z.union([z.object({ retried: z.string() }), z.object({ refused: z.string() })]).optional(),
  attempt: z.union([z.object({ started: z.number() }), z.object({ refused: z.string() })]).optional(),
  queue: z.union([z.object({ queued: z.string(), claimed: z.boolean() }), z.object({ refused: z.string() })]).optional(),
  complete: z.union([z.object({ completed: z.string(), issue: z.string(), ready: z.boolean() }), z.object({ refused: z.string() })]).optional(),
  archive: z.union([z.object({ archived: z.string() }), z.object({ refused: z.string() })]).optional(),
});

/** What the runner made of an intent: the result it stored, said for the owner. */
export function describeOutcome(kind: InboxIntentKind, raw: string | null): Described {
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
    case "archive_issue": {
      const a = result.archive;
      if (!a) break;
      return "refused" in a ? { status: "failed", message: a.refused } : { status: "done", message: `Archived ${a.archived} as Canceled.` };
    }
    default: {
      const never: never = kind;
      throw new Error(`unknown inbox intent ${String(never)}`);
    }
  }
  return { status: "failed", message: "The runner's answer could not be read." };
}
