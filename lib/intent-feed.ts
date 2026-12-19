import { sql } from "drizzle-orm";
import { intents, type IntentRow } from "@/db/schema";

// The columns the panel's live intents feed carries: enough to say where a request is, nothing more.
// detail can hold the owner's answer, and an open_t3 result holds a one-time pairing link, so
// neither reaches the browser; an issue's request keeps only the issue id (or an archive's key) from its detail.

export const INTENT_FEED_LIMIT = 100;

/** An archive_issue's subject in the feed, as issue_id below writes it; the prefix keeps it from matching a backlog row's id. */
export const archiveSubject = (issueKey: string) => `archive:${issueKey}`;

export const intentFeedColumns = {
  id: intents.id,
  kind: intents.kind,
  job_id: intents.job_id,
  issue_id: sql<string | null>`case when ${intents.kind} in ('queue_issue', 'complete_blocker') then ${intents.detail}::jsonb ->> 'issueId' when ${intents.kind} = 'archive_issue' then 'archive:' || (${intents.detail}::jsonb ->> 'issue') end`.as("issue_id"),
  created_at: intents.created_at,
  leased_by: intents.leased_by,
  lease_until: intents.lease_until,
  handled_at: intents.handled_at,
  retry_at: intents.retry_at,
  attempts: intents.attempts,
  result: sql<string | null>`case when ${intents.kind} = 'open_t3' then null else ${intents.result} end`.as("result"),
};

export type IntentFeedRow = Pick<IntentRow, "id" | "kind" | "job_id" | "created_at" | "leased_by" | "lease_until" | "handled_at" | "retry_at" | "attempts" | "result"> & {
  issue_id: string | null;
};
