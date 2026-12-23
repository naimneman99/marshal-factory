"use client";

import { ArchiveIcon, XIcon } from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { memo, startTransition, Suspense, use, useMemo, useOptimistic, useState, useSyncExternalStore, type ComponentProps } from "react";
import { Button } from "@/components/ui/button";
import type { AgentRow, AuditRow, BacklogIssueRow, DigestRow, EventRow, JobEvidenceRow, MachineRow, RepoSettingsRow, RunRow, SpendSliceRow } from "@/db/schema";
import type { PanelJobRow } from "@/lib/panel-jobs";
import type { PanelRepo } from "@/lib/panel-repos";
import { Board } from "./board";
import { matchesFilter, panelCards, type JobFilter } from "./cards";
import { splitArchived } from "@/lib/archive";
import { sandboxState } from "@/lib/execution";
import { attemptBranch } from "@/lib/factory";
import { inboxItems, itemId } from "@/lib/inbox";
import { reportedHarnesses } from "@/lib/machine";
import { cn } from "@/lib/utils";
import { groupBy, spendOf } from "./format";
import { Inbox } from "./inbox";
import { IntentsProvider } from "./intents";
import type { IntentFeedRow } from "@/lib/intent-feed";
import { FullViewToggle, useEscapeToSidePanel, useFullView } from "./full-view";
import { JobList } from "./job-list";
import { JOB_VIEW_COOKIE, jobsHref, type JobView } from "./job-view";
import { NewJobButton } from "./new-job-button";
import { OtherActivity } from "./other-activity";
import type { PullRequest } from "@/lib/github-activity";
import { RunDetail } from "./run-detail";
import { RunDetailSkeleton } from "./skeletons";
import { worstFeed, type FeedHealth } from "./feed-recovery";
import { usePanelRepos } from "./repo-feed";
import { useAgents, useBacklog, useJobs, useMachines, useRuns } from "./feeds";
import { useFeed, type Feed } from "./sealed";
import { PanelFooter, PanelHeader, type KeyHint } from "./panel-header";
import { RepoSelect, repoOptions, useRepoFilter, useRepoLabels } from "./repo-filter";
import { StatsStrip } from "./stats-strip";
import { useAfterHydration } from "./time";

export type DetailProps = {
  sessionId: string;
  agents: Feed<AgentRow>;
  /** Where the run's spend went, per transcript, stage, model and effort. */
  spend: Feed<SpendSliceRow>;
  events: Feed<EventRow>;
  stages: Feed<EventRow>;
  stagesPath: string;
  /** Present when the run belongs to a job. */
  audit: { feed: Feed<AuditRow>; path: string } | undefined;
  /** The job's evidence per commit; present when the run belongs to a job. */
  evidence: { feed: Feed<JobEvidenceRow>; path: string } | undefined;
};

/** The open run: its id right away, its feeds once they load. */
export type OpenRun = { sessionId: string; data: Promise<DetailProps> };

type LoadedDetailProps = Omit<ComponentProps<typeof RunDetail>, "agents" | "spend" | "events" | "stages" | "stagesPath" | "audit" | "evidence"> & {
  data: Promise<DetailProps>;
};

/** Suspends until the run's feeds arrive, so the page around it never waits for them. */
function LoadedRunDetail({ data, ...props }: LoadedDetailProps) {
  const { agents, spend, events, stages, stagesPath, audit, evidence } = use(data);
  return <RunDetail {...props} agents={agents} spend={spend} events={events} stages={stages} stagesPath={stagesPath} audit={audit} evidence={evidence} />;
}

export type PanelView = "inbox" | "jobs" | "activity";

const LIST_KEYS: readonly KeyHint[] = [
  { keys: ["J", "K"], label: "move" },
  { keys: ["↵"], label: "open" },
  { keys: ["Esc"], label: "close" },
];

const FULL_VIEW_KEYS: readonly KeyHint[] = [{ keys: ["Esc"], label: "side panel" }];

function viewMeta(view: PanelView) {
  switch (view) {
    case "inbox":
      return { title: "Inbox", job: false };
    case "jobs":
      return { title: "Jobs", job: true };
    case "activity":
      return { title: "Other activity", job: false };
    default: {
      const never: never = view;
      throw new Error(`unknown view ${String(never)}`);
    }
  }
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function footerSummary(view: PanelView, counts: { jobs: number; sessions: number; inbox: number }) {
  switch (view) {
    case "inbox":
      return counts.inbox === 0 ? "Nothing waiting" : `${plural(counts.inbox, "item", "items")} waiting on you`;
    case "jobs":
      return plural(counts.jobs, "job", "jobs");
    case "activity":
      return plural(counts.sessions, "session", "sessions");
    default: {
      const never: never = view;
      throw new Error(`unknown view ${String(never)}`);
    }
  }
}

/** Where closing the run detail goes: the same page, in the same layout. */
function closeHref(view: PanelView, jobView: JobView, archived: boolean) {
  switch (view) {
    case "inbox":
      return "/inbox";
    case "jobs":
      return jobsHref(jobView, undefined, archived);
    case "activity":
      return "/activity";
    default: {
      const never: never = view;
      throw new Error(`unknown view ${String(never)}`);
    }
  }
}

const WIDE = "(min-width: 64rem)";

/** Whether the page is at Tailwind's lg or wider; the server assumes it is. */
function useWide() {
  return useSyncExternalStore(
    (notify) => {
      window.addEventListener("resize", notify);
      return () => window.removeEventListener("resize", notify);
    },
    () => window.matchMedia(WIDE).matches,
    () => true,
  );
}

/** The jobs page's board or list. Switching keeps the page mounted, so the live feeds stay subscribed. */
function useJobView(current: JobView) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [jobView, setOptimistic] = useOptimistic(current);
  const switchTo = (next: JobView) => {
    document.cookie = `${JOB_VIEW_COOKIE}=${next}; path=/; max-age=${60 * 60 * 24 * 365}`;
    const params = new URLSearchParams(searchParams);
    params.set("view", next);
    startTransition(() => {
      setOptimistic(next);
      router.replace(`/?${params}`, { scroll: false });
    });
  };
  return [jobView, switchTo] as const;
}

type LivePanelProps = Omit<ComponentProps<typeof LivePanelBody>, "registry" | "reposHealth"> & { repos: Feed<RepoSettingsRow> };

/** Subscribes to the registry apart from the page, so a write that leaves the repo names and flags alone renders nothing below. */
export function LivePanel({ repos, ...props }: LivePanelProps) {
  const { repos: registry, status, error } = usePanelRepos(repos);
  const reposHealth = useMemo(() => ({ status, error }), [status, error]);
  return <LivePanelBody {...props} registry={registry} reposHealth={reposHealth} />;
}

const LivePanelBody = memo(function LivePanelBody({
  view,
  jobView: currentJobView,
  repo: currentRepo,
  archived,
  registry,
  reposHealth,
  jobs,
  backlog,
  runs,
  agents,
  machines,
  intents,
  digest,
  outsidePrs,
  detail,
  inboxItem,
}: {
  view: PanelView;
  /** The jobs page's layout, from ?view or the remembered one. */
  jobView: JobView;
  /** The repo the jobs page and the inbox show, from ?repo or the remembered one; null shows all. */
  repo: string | null;
  /** The jobs page shows the archive, from ?archived=1. */
  archived: boolean;
  registry: readonly PanelRepo[];
  reposHealth: FeedHealth;
  /** The inbox item open on the right, by its itemId. */
  inboxItem: string | undefined;
  jobs: Feed<PanelJobRow>;
  backlog: Feed<BacklogIssueRow>;
  runs: Feed<RunRow>;
  agents: Feed<AgentRow>;
  machines: Feed<MachineRow>;
  /** The latest requests to the runners, which actions and cards follow. */
  intents: Feed<IntentFeedRow>;
  /** The latest digest; loaded for the inbox view only. */
  digest: Feed<DigestRow> | undefined;
  /** PRs no factory job opened, newest first; loaded for the activity view only. */
  outsidePrs: readonly PullRequest[];
  detail: OpenRun | undefined;
}) {
  const { rows: jobRows, ...jobsHealth } = useJobs(jobs);
  const { rows: issueRows, ...backlogHealth } = useBacklog(backlog);
  const { rows: runRows, ...runsHealth } = useRuns(runs);
  const { rows: agentRows, ...agentsHealth } = useAgents(agents);
  const { rows: machineRows, ...machinesHealth } = useMachines(machines);
  const { rows: intentRows, ...intentsHealth } = useFeed(intents, "/api/live/intents");
  const { status, error } = worstFeed([jobsHealth, backlogHealth, runsHealth, agentsHealth, machinesHealth, intentsHealth, reposHealth]);
  const machineById = useMemo(() => new Map(machineRows.map((m) => [m.id, m])), [machineRows]);

  const agentsBySession = useMemo(
    () => groupBy(agentRows, (a) => a.session_id),
    [agentRows],
  );
  const harnesses = useMemo(() => reportedHarnesses(machineRows, 0) ?? [], [machineRows]);
  const enabledHarnesses = useMemo(() => harnesses.filter((h) => h.enabled), [harnesses]);
  // Archived jobs leave the board, the list, the inbox and their counts.
  const { shown: liveJobs, archived: archivedJobs } = useMemo(() => splitArchived(jobRows), [jobRows]);
  const { live: liveCards, archived: archivedCards } = useMemo(() => panelCards(jobRows, runRows, harnesses), [jobRows, runRows, harnesses]);
  const showArchive = view === "jobs" && archived;
  const cards = showArchive ? archivedCards : liveCards;
  const unstaged = useMemo(() => {
    const claimed = new Set(jobRows.map((j) => j.key));
    return runRows.filter((r) => r.stage === null && !(r.job_key && claimed.has(r.job_key)));
  }, [jobRows, runRows]);
  const sandboxNote = useMemo(() => {
    const states = jobRows.map(sandboxState);
    const running = states.filter((s) => s === "running").length;
    const hibernated = states.filter((s) => s === "hibernated").length;
    if (running + hibernated === 0) return null;
    return `${running} in sandboxes${hibernated > 0 ? `, ${hibernated} hibernated` : ""}`;
  }, [jobRows]);
  const startOfToday = useAfterHydration(() => new Date().setHours(0, 0, 0, 0), 0);
  const selectedRun = detail && runRows.find((r) => r.session_id === detail.sessionId);
  const selectedJob = selectedRun?.job_key
    ? jobRows.find((j) => j.key === selectedRun.job_key)
    : undefined;

  const inboxCount = useMemo(() => inboxItems(liveJobs, issueRows).length, [liveJobs, issueRows]);
  const fullView = useFullView();
  // Here rather than in RunDetail, so Esc leaves full view while the run is still loading too.
  useEscapeToSidePanel(selectedRun && detail ? fullView : { ...fullView, full: false });
  const [jobView, switchJobView] = useJobView(currentJobView);

  // The filter applies to the loaded feeds; the inbox count stays global.
  const options = useMemo(() => repoOptions(registry, showArchive ? archivedJobs : liveJobs), [registry, showArchive, archivedJobs, liveJobs]);
  const repoLabels = useRepoLabels(options);
  const [repoChoice, pickRepo] = useRepoFilter(currentRepo);
  const repo = options.some((o) => o.repo === repoChoice) ? repoChoice : null;
  const shownJobs = useMemo(() => (repo ? liveJobs.filter((j) => j.repo === repo) : liveJobs), [liveJobs, repo]);
  const shownCards = useMemo(() => (repo ? cards.filter((c) => c.repo === repo) : cards), [cards, repo]);
  // The strip's Working and Needs you tiles filter the live board and list; the archive has neither.
  const [jobFilter, setJobFilter] = useState<JobFilter | null>(null);
  const filterable = view === "jobs" && !showArchive;
  const filter = filterable ? jobFilter : null;
  const listedCards = useMemo(() => (filter ? shownCards.filter((c) => matchesFilter(c, filter)) : shownCards), [shownCards, filter]);
  const stripJobs = useMemo(() => (repo ? jobRows.filter((j) => j.repo === repo) : jobRows), [jobRows, repo]);
  const shownIssues = useMemo(() => (repo ? issueRows.filter((i) => i.repo === repo) : issueRows), [issueRows, repo]);
  const shownInbox = useMemo(() => (repo ? inboxItems(shownJobs, shownIssues).length : inboxCount), [repo, shownJobs, shownIssues, inboxCount]);
  const inboxOpen = useMemo(
    () => view === "inbox" && inboxItem !== undefined && inboxItems(shownJobs, shownIssues).some((i) => itemId(i) === inboxItem),
    [view, inboxItem, shownJobs, shownIssues],
  );
  const runFull = fullView.full && selectedRun !== undefined;
  // Below lg an open run takes the whole width, so the list unmounts like in full view and its row keys stop.
  const wide = useWide();
  const runCovers = runFull || (selectedRun !== undefined && detail !== undefined && !wide);
  const repoSelect = options.length > 0 && <RepoSelect options={options} value={repo} onChange={pickRepo} />;

  const meta = viewMeta(view);
  const activeSessions = unstaged.filter((r) => r.status === "active").length;
  const content = (() => {
    switch (view) {
      case "inbox":
        if (!digest) throw new Error("the inbox view loads the digest");
        return <Inbox digest={digest} jobs={shownJobs} issues={shownIssues} cards={cards} selected={inboxItem} repoLabels={repoLabels} fullView={fullView} />;
      case "jobs":
        return showArchive ? (
          <JobList cards={shownCards} agentsBySession={agentsBySession} selected={detail?.sessionId} machines={machineById} repoLabels={repoLabels} archived />
        ) : jobView === "board" ? (
          <Board cards={listedCards} agentsBySession={agentsBySession} selected={detail?.sessionId} machines={machineById} repoLabels={repoLabels} />
        ) : (
          <JobList
            cards={listedCards}
            agentsBySession={agentsBySession}
            selected={detail?.sessionId}
            machines={machineById}
            repoLabels={repoLabels}
            filtered={filter !== null}
          />
        );
      case "activity":
        return <OtherActivity runs={unstaged} pullRequests={outsidePrs} agentsBySession={agentsBySession} selected={detail?.sessionId} />;
      default: {
        const never: never = view;
        throw new Error(`unknown view ${String(never)}`);
      }
    }
  })();

  return (
    <IntentsProvider rows={intentRows} machineById={machineById}>
      <PanelHeader
        title={showArchive ? "Archived jobs" : meta.title}
        jobView={view === "jobs" && !showArchive ? { current: jobView, onChange: switchJobView } : undefined}
        actions={
          meta.job ? (
            <>
              {repoSelect}
              {(showArchive || archivedCards.length > 0) && (
                <Button
                  render={<Link href={jobsHref(jobView, undefined, !showArchive)} scroll={false} />}
                  variant={showArchive ? "secondary" : "ghost"}
                  size="sm"
                  aria-pressed={showArchive}
                  className={showArchive ? undefined : "text-muted-foreground"}
                >
                  <ArchiveIcon data-icon="inline-start" />
                  Archived {archivedCards.length}
                </Button>
              )}
              <NewJobButton harnesses={enabledHarnesses} repos={registry} />
            </>
          ) : view === "inbox" ? (
            repoSelect
          ) : undefined
        }
      />
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <StatsStrip
          cards={view === "jobs" ? shownCards : liveCards.filter((c) => !repo || c.repo === repo)}
          jobs={stripJobs}
          machines={machineRows}
          agentsBySession={agentsBySession}
          startOfToday={startOfToday}
          repoLabels={repoLabels}
          filter={filterable ? { value: jobFilter, onChange: setJobFilter } : undefined}
        />
        <div className={cn("grid min-h-0 flex-1 grid-cols-1", selectedRun && !runFull && "lg:grid-cols-[minmax(0,1fr)_min(600px,46%)]")}>
          {/* Below lg an open run takes the whole width; closing it brings the page back. The class covers the first paint. */}
          {!runCovers && <div className={cn("contents", selectedRun && "max-lg:hidden")}>{content}</div>}
          {selectedRun && detail && (
            // Keyed by run, so opening another card shows the skeleton instead of holding the last run.
            <Suspense
              key={detail.sessionId}
              fallback={
                <RunDetailSkeleton
                  controls={
                    <>
                      <FullViewToggle {...fullView} />
                      <Button render={<Link href={closeHref(view, jobView, showArchive)} scroll={false} />} variant="ghost" size="icon-sm" aria-label="Close run">
                        <XIcon />
                      </Button>
                    </>
                  }
                />
              }
            >
              <LoadedRunDetail
                data={detail.data}
                run={selectedRun}
                closeHref={closeHref(view, jobView, showArchive)}
                fullView={fullView}
                job={selectedJob}
                machine={selectedJob?.machine_id ? machineById.get(selectedJob.machine_id) : undefined}
                harnesses={harnesses}
                jobSpend={
                  selectedJob
                    ? {
                        usd: spendOf(
                          runRows.filter((r) => r.branch === attemptBranch(selectedJob.key, selectedJob.attempt)),
                          agentsBySession,
                        ),
                        attempt: selectedJob.attempt,
                      }
                    : undefined
                }
              />
            </Suspense>
          )}
        </div>
      </div>
      <PanelFooter
        status={status}
        error={error}
        note={[view === "activity" && `${activeSessions} active`, sandboxNote].filter(Boolean).join(" · ")}
        summary={
          showArchive
            ? plural(shownCards.length, "archived job", "archived jobs")
            : filter
              ? `${listedCards.length} of ${plural(shownCards.length, "job", "jobs")} · ${filter === "working" ? "working" : "need you"}`
              : footerSummary(view, { jobs: shownCards.length, sessions: unstaged.length, inbox: shownInbox })
        }
        keys={
          fullView.full && (selectedRun || inboxOpen)
            ? FULL_VIEW_KEYS
            : (view === "jobs" && (jobView === "list" || showArchive)) || view === "inbox"
              ? LIST_KEYS
              : undefined
        }
      />
    </IntentsProvider>
  );
});
