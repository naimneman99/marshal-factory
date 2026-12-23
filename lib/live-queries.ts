import { createRealtime } from "@neon/realtime/server";
import { drizzleAdapter } from "@neon/realtime-drizzle";
import { and, asc, desc, eq, getTableColumns, gte, ne, notInArray, or } from "drizzle-orm";
import { cache } from "react";
import { db } from "@/db/client";
import { agents, auditLog, backlogIssues, digests, events, intents, jobEvidence, jobs, machines, repoSettings, runs, spendSlices } from "@/db/schema";
import { isJobKey } from "@/lib/factory";
import { INTENT_FEED_LIMIT, intentFeedColumns } from "@/lib/intent-feed";
import { panelJobColumns } from "@/lib/panel-jobs";
import type { JobId } from "@/lib/sources/shapes";
import { assertOwner } from "@/lib/auth/server";

const realtime = createRealtime({
  secret: process.env.NEON_REALTIME_SECRET!,
  db: new URL(process.env.DATABASE_URL!).pathname.slice(1),
  adapter: drizzleAdapter(),
});

type SealableQuery = Parameters<typeof realtime.seal>[0]["query"];

export const SESSION_AGENT_LIMIT = 200;
export const FEED_LIMIT = 50;

// Live queries must be deterministic, so none of these call now(); feedFloor passes a fixed date instead.
//
// Realtime sends one changed row for a plain or filtered select, but the whole result again for any
// change to a query with ORDER BY or LIMIT, in a subquery too, and every byte counts against Neon's
// network transfer. So the feeds of whole tables that the runner keeps writing have neither: a filter
// bounds them and components/panel/feeds.ts sorts them. The small and per-run ones keep their ORDER BY.

/**
 * The start (UTC) of the month two months back: the panel shows two to three months of runs, agents
 * and finished jobs. It moves only once a month, since a feed can renew only the query it began with;
 * a tab open across that moment has its renewal refused and recovers as from any lost feed.
 */
export const feedFloor = (now = new Date()) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 2, 1));

export const runsQuery = (floor = feedFloor()) =>
  db.select(getTableColumns(runs)).from(runs).where(gte(runs.last_event_at, floor));

/** Feeds per-card agent counts and cost on the board. */
export const agentsOverviewQuery = (floor = feedFloor()) =>
  db.select(getTableColumns(agents)).from(agents).where(gte(agents.started_at, floor));

export const sessionAgentsQuery = (sessionId: string) =>
  db
    .select(getTableColumns(agents))
    .from(agents)
    .where(eq(agents.session_id, sessionId))
    .orderBy(agents.started_at)
    .limit(SESSION_AGENT_LIMIT);

export const SPEND_SLICE_LIMIT = 500;

/** Where the session's spend went, per transcript, stage, model and effort. */
export const sessionSpendQuery = (sessionId: string) =>
  db
    .select(getTableColumns(spendSlices))
    .from(spendSlices)
    .where(eq(spendSlices.session_id, sessionId))
    .orderBy(asc(spendSlices.agent_id), asc(spendSlices.stage), asc(spendSlices.model), asc(spendSlices.effort))
    .limit(SPEND_SLICE_LIMIT);

export const sessionEventsQuery = (sessionId: string) =>
  db
    .select(getTableColumns(events))
    .from(events)
    // Usage snapshots arrive every half minute and would push everything else out of the feed.
    .where(and(eq(events.session_id, sessionId), ne(events.kind, "usage")))
    .orderBy(desc(events.at), desc(events.event_id))
    .limit(FEED_LIMIT);

/** Every open job, however old, and the finished ones since the floor. */
export const jobsQuery = (floor = feedFloor()) =>
  db
    .select(panelJobColumns)
    .from(jobs)
    .where(or(gte(jobs.claimed_at, floor), notInArray(jobs.stage, ["merged", "failed"])));

/** Every backlog issue; the Backlog page, the inbox and its count group and filter them in the browser. */
export const backlogQuery = () => db.select(getTableColumns(backlogIssues)).from(backlogIssues);

/** The latest digest alone: the next one replaces it on the inbox, so older ones are never listed. */
export const latestDigestQuery = () =>
  db
    .select(getTableColumns(digests))
    .from(digests)
    .orderBy(desc(digests.at))
    .limit(1);

/** The latest requests to the runners, so every tab follows an action to Done or Failed. */
export const recentIntentsQuery = () =>
  db
    .select(intentFeedColumns)
    .from(intents)
    .orderBy(desc(intents.created_at), desc(intents.id))
    .limit(INTENT_FEED_LIMIT);

export const machinesQuery = () => db.select(getTableColumns(machines)).from(machines);

/** The repo registry; every page derives its repo names, filter and onboarding state from it. */
export const repoSettingsQuery = () =>
  db.select(getTableColumns(repoSettings)).from(repoSettings).orderBy(asc(repoSettings.repo));

export const STAGE_HISTORY_LIMIT = 100;

export const sessionStagesQuery = (sessionId: string) =>
  db
    .select(getTableColumns(events))
    .from(events)
    .where(and(eq(events.session_id, sessionId), eq(events.kind, "stage")))
    .orderBy(asc(events.at), asc(events.event_id))
    .limit(STAGE_HISTORY_LIMIT);

/** Every stage report for a job, across all the sessions that worked on it. */
export const jobStagesQuery = (jobKey: string) =>
  db
    .select(getTableColumns(events))
    .from(events)
    .where(and(eq(events.job_key, jobKey), eq(events.kind, "stage")))
    .orderBy(asc(events.at), asc(events.event_id))
    .limit(STAGE_HISTORY_LIMIT);

export const AUDIT_LIMIT = 50;

export const jobAuditQuery = (jobId: JobId) =>
  db
    .select(getTableColumns(auditLog))
    .from(auditLog)
    .where(eq(auditLog.job_id, jobId))
    .orderBy(desc(auditLog.at), desc(auditLog.id))
    .limit(AUDIT_LIMIT);

export const EVIDENCE_LIMIT = 20;

/** The checks run at each of the job's commits, newest first. */
export const jobEvidenceQuery = (jobKey: string) =>
  db
    .select(getTableColumns(jobEvidence))
    .from(jobEvidence)
    .where(eq(jobEvidence.job_key, jobKey))
    .orderBy(desc(jobEvidence.recorded_at), desc(jobEvidence.sha))
    .limit(EVIDENCE_LIMIT);

export async function jobIdForKey(jobKey: string) {
  await assertOwner();
  const [row] = await db.select({ id: jobs.id }).from(jobs).where(eq(jobs.key, jobKey));
  return row?.id;
}

export async function runJob(sessionId: string) {
  await assertOwner();
  const [row] = await db
    .select({ jobKey: runs.job_key, jobId: jobs.id })
    .from(runs)
    .leftJoin(jobs, eq(jobs.key, runs.job_key))
    .where(eq(runs.session_id, sessionId));
  return { jobKey: row?.jobKey ?? undefined, jobId: row?.jobId ?? undefined };
}

/** Runs the query for server rendering and seals it for the browser subscription. */
export async function load<Q extends SealableQuery>(
  query: Q,
) {
  await assertOwner();
  const [initialData, sealedQuery] = await Promise.all([query, realtime.seal({ query })]);
  return { initialData, sealedQuery };
}

// The layout and the page both show these, so one request reads each once.
export const loadJobs = cache(() => load(jobsQuery()));
export const loadBacklog = cache(() => load(backlogQuery()));
export const loadMachines = cache(() => load(machinesQuery()));

/** Answers a live route's renewal with a fresh seal of the same query. */
export async function sealedResponse(query: SealableQuery) {
  await assertOwner();
  return Response.json(await realtime.seal({ query }), {
    headers: { "Cache-Control": "no-store" },
  });
}

export const parseJobKey = (value: string) => (isJobKey(value) ? value : undefined);
