import { cookies } from "next/headers";
import { Suspense } from "react";
import { JOB_VIEW_COOKIE, parseJobView } from "@/components/panel/job-view";
import { LivePanel, type DetailProps, type PanelView } from "@/components/panel/live-panel";
import { PanelPageSkeleton } from "@/components/panel/skeletons";
import { db } from "@/db/client";
import {
  agentsOverviewQuery,
  backlogQuery,
  jobAuditQuery,
  jobEvidenceQuery,
  jobsQuery,
  jobStagesQuery,
  load,
  machinesQuery,
  parseJobKey,
  recentIntentsQuery,
  runJob,
  runsQuery,
  sessionAgentsQuery,
  sessionEventsQuery,
  sessionSpendQuery,
  sessionStagesQuery,
} from "@/lib/live-queries";
import { REPO_FILTER_COOKIE, repoFilter } from "@/lib/repo-filter";
import { parseSessionId, runFeedPath } from "@/lib/run-links";
import { readRegistry } from "@/lib/repositories";
import { readPullRequests } from "@/lib/github-activity";

async function loadDetail(sessionId: string): Promise<DetailProps> {
  const { jobKey, jobId } = await runJob(sessionId);
  const [agents, spend, events, stages, audit, evidence] = await Promise.all([
    load(sessionAgentsQuery(sessionId)),
    load(sessionSpendQuery(sessionId)),
    load(sessionEventsQuery(sessionId)),
    load(jobKey ? jobStagesQuery(jobKey) : sessionStagesQuery(sessionId)),
    jobId ? load(jobAuditQuery(jobId)) : undefined,
    jobId && jobKey ? load(jobEvidenceQuery(jobKey)) : undefined,
  ]);
  const stagesPath = jobKey
    ? `/api/live/jobs/${encodeURIComponent(jobKey)}/stages`
    : runFeedPath("stages", sessionId);
  const auditFeed = audit && jobKey ? { feed: audit, path: `/api/live/jobs/${encodeURIComponent(jobKey)}/audit` } : undefined;
  const evidenceFeed = evidence && jobKey ? { feed: evidence, path: `/api/live/jobs/${encodeURIComponent(jobKey)}/evidence` } : undefined;
  return { sessionId, agents, spend, events, stages, stagesPath, audit: auditFeed, evidence: evidenceFeed };
}

/** The inbox item open on the right: a job by `?job=<key>`, else a backlog issue by `?issue=<key>`. */
function inboxItem(job: unknown, issue: unknown) {
  const key = (value: unknown) => (typeof value === "string" ? parseJobKey(value) : undefined);
  const jobKey = key(job);
  if (jobKey) return `job:${jobKey}`;
  const issueKey = key(issue);
  return issueKey ? `issue:${issueKey}` : undefined;
}

async function Panel({ view, searchParams }: { view: PanelView; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { run, job, issue, view: rawView, repo, archived } = await searchParams;
  const sessionId = parseSessionId(typeof run === "string" ? run : undefined);
  // Not awaited: the page streams while the run's own feeds load, and the side panel waits for them on its own.
  const detail = sessionId ? { sessionId, data: loadDetail(sessionId) } : undefined;
  const [jobs, backlog, runs, agents, machines, intents, jar] = await Promise.all([
    load(jobsQuery()),
    load(backlogQuery()),
    load(runsQuery()),
    load(agentsOverviewQuery()),
    load(machinesQuery()),
    load(recentIntentsQuery()),
    cookies(),
  ]);
  const jobView = parseJobView(rawView) ?? parseJobView(jar.get(JOB_VIEW_COOKIE)?.value) ?? "board";
  // After the loads, which check the owner.
  const [registry, outsidePrs] = await Promise.all([
    readRegistry(db),
    view === "activity" ? readPullRequests(db, { outsideOnly: true, limit: OUTSIDE_PR_LIMIT }) : [],
  ]);
  return (
    <LivePanel
      view={view}
      jobView={jobView}
      repo={repoFilter(repo, jar.get(REPO_FILTER_COOKIE)?.value)}
      archived={view === "jobs" && archived === "1"}
      registry={registry.map((r) => ({ repo: r.repo, display_name: r.display_name, enabled: r.enabled, is_default: r.is_default }))}
      jobs={jobs}
      backlog={backlog}
      runs={runs}
      agents={agents}
      machines={machines}
      intents={intents}
      outsidePrs={outsidePrs}
      detail={detail}
      inboxItem={inboxItem(job, issue)}
    />
  );
}

/** How many PRs opened outside the factory Other activity lists. */
const OUTSIDE_PR_LIMIT = 30;

/** The inbox, the jobs page (board or list) and the other-activity page share their data, their live feeds and run detail. */
export function PanelPage({ view, searchParams }: { view: PanelView; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  return (
    <Suspense fallback={<PanelPageSkeleton view={view} />}>
      <Panel view={view} searchParams={searchParams} />
    </Suspense>
  );
}
