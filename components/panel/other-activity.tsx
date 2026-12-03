import { ExternalLinkIcon } from "lucide-react";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import type { AgentRow, RunRow } from "@/db/schema";
import type { PullRequest, PullRequestState } from "@/lib/github-activity";
import { cn } from "@/lib/utils";
import { RunCard } from "./run-card";
import { STAGE_META } from "./stages";
import { ShortTime } from "./time";

const STATE: Record<PullRequestState, { label: string; dot: string }> = {
  open: { label: "Open", dot: STAGE_META.pr.dot },
  merged: { label: "Merged", dot: STAGE_META.merged.dot },
  closed: { label: "Closed", dot: STAGE_META.failed.dot },
};

/** PRs no factory job opened: work merged by hand still shows up in the factory. */
function OutsidePullRequests({ pullRequests }: { pullRequests: readonly PullRequest[] }) {
  if (pullRequests.length === 0) return null;
  return (
    <section className="flex flex-col gap-2">
      <h2 className="text-sm font-medium">Pull requests outside the factory</h2>
      <ul className="divide-y rounded-lg border">
        {pullRequests.map((pr) => (
          <li key={pr.url} className="flex items-center gap-3 px-3 py-2 text-sm">
            <span className={cn("size-2 shrink-0 rounded-full", STATE[pr.state].dot)} title={STATE[pr.state].label} />
            <a href={pr.url} target="_blank" rel="noreferrer" title={pr.title} className="inline-flex min-w-0 flex-1 items-center gap-1 underline-offset-2 hover:underline">
              <span className="truncate">
                #{pr.number} {pr.title}
              </span>
              <ExternalLinkIcon className="size-3 shrink-0" />
            </a>
            <span className="hidden shrink-0 font-mono text-xs text-muted-foreground sm:inline">{pr.repo}</span>
            <span className="shrink-0 text-xs text-muted-foreground">
              {STATE[pr.state].label}
              {pr.author ? ` · ${pr.author}` : ""} · <ShortTime date={pr.at} />
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

/**
 * Work the factory didn't start: pull requests opened outside it (from GitHub's deliveries), and
 * Claude Code sessions that report no factory stage, such as hand-started work in a factory repo.
 */
export function OtherActivity({
  runs,
  pullRequests,
  agentsBySession,
  selected,
}: {
  runs: readonly RunRow[];
  pullRequests: readonly PullRequest[];
  agentsBySession: Map<string, AgentRow[]>;
  selected: string | undefined;
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto p-5">
      <OutsidePullRequests pullRequests={pullRequests} />
      {runs.length === 0 ? (
        <Empty className="border">
          <EmptyHeader>
            <EmptyTitle>No other sessions</EmptyTitle>
            <EmptyDescription>
              Claude Code sessions that never report a stage appear here as soon as the reporter hook sends their first event.
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(236px,1fr))] gap-2.5">
          {runs.map((run) => (
            <RunCard key={run.session_id} run={run} agents={agentsBySession.get(run.session_id) ?? []} selected={run.session_id === selected} />
          ))}
        </div>
      )}
    </div>
  );
}
