"use client";

import Link from "next/link";
import { memo, useMemo } from "react";
import { Badge } from "@/components/ui/badge";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import type { BacklogIssueRow, RepoSettingsRow } from "@/db/schema";
import { BACKLOG_LABELS, backlogKind, inInbox, NO_BLOCKERS, type BacklogKind, type Blocker } from "@/lib/backlog";
import { itemHref } from "@/lib/inbox";
import { cn } from "@/lib/utils";
import type { PanelRepo } from "@/lib/panel-repos";
import { worstFeed, type FeedHealth } from "./feed-recovery";
import { usePanelRepos } from "./repo-feed";
import { PanelFooter, PanelHeader } from "./panel-header";
import { RepoSelect, repoOptions, useRepoFilter, useRepoLabels } from "./repo-filter";
import { useBacklog } from "./feeds";
import type { Feed } from "./sealed";

/** Each group's dot, in the order the page shows them: what the owner can act on first. */
const GROUPS: readonly { kind: BacklogKind | null; label: string; dot: string }[] = [
  { kind: "ready", label: BACKLOG_LABELS.ready, dot: "bg-success" },
  { kind: "needs_you", label: BACKLOG_LABELS.needs_you, dot: "bg-info" },
  { kind: "blocked", label: BACKLOG_LABELS.blocked, dot: "bg-warning" },
  { kind: null, label: NO_BLOCKERS, dot: "bg-faint" },
];

export const BACKLOG_DOT: Record<"ready" | "needs_you", string> = { ready: "bg-success", needs_you: "bg-info" };

const byKey = (a: { key: string }, b: { key: string }) => a.key.localeCompare(b.key, undefined, { numeric: true });

/** What blocks an issue: open ones first, closed ones struck through. */
export function BlockerList({ blockers, className }: { blockers: readonly Blocker[]; className?: string }) {
  const sorted = [...blockers].sort((a, b) => Number(a.done) - Number(b.done) || byKey(a, b));
  return (
    <ul className={cn("flex flex-col gap-1", className)}>
      {sorted.map((b) => (
        <li key={b.externalId} className={cn("flex min-w-0 items-center gap-2 text-xs", b.done && "text-faint")}>
          <a href={b.url} target="_blank" rel="noreferrer" className={cn("shrink-0 font-mono hover:underline", b.done ? "line-through" : "text-muted-foreground")}>
            {b.key}
          </a>
          <span className={cn("min-w-0 flex-1 truncate", b.done && "line-through")}>{b.title}</span>
          {b.factory && (
            <Badge variant="outline" size="sm" className="shrink-0 font-normal">
              factory
            </Badge>
          )}
          <span className="hidden w-24 shrink-0 truncate @md:block">{b.state}</span>
          <span className="hidden w-28 shrink-0 truncate @lg:block">{b.assignee?.name ?? "Unassigned"}</span>
        </li>
      ))}
    </ul>
  );
}

function IssueRow({ issue, repoLabels }: { issue: BacklogIssueRow; repoLabels: ReadonlyMap<string, string> | undefined }) {
  const kind = backlogKind(issue.blockers);
  return (
    <li className="flex flex-col gap-1.5 border-b px-4 py-2.5 @3xl:px-5">
      <div className="flex min-w-0 items-center gap-3">
        <a href={issue.url} target="_blank" rel="noreferrer" className="w-24 shrink-0 truncate font-mono text-xs text-muted-foreground hover:underline">
          {issue.key}
        </a>
        <span className="min-w-0 flex-1 truncate">{issue.title}</span>
        {inInbox(kind) && (
          <Link href={itemHref(`issue:${issue.key}`)} className="shrink-0 text-xs text-muted-foreground underline-offset-2 hover:underline">
            In the inbox
          </Link>
        )}
        {repoLabels && <span className="hidden w-28 shrink-0 truncate text-xs text-muted-foreground @2xl:block">{repoLabels.get(issue.repo)}</span>}
        <span className="hidden w-24 shrink-0 truncate text-xs text-muted-foreground @md:block">{issue.state}</span>
        <span className="hidden w-28 shrink-0 truncate text-xs text-muted-foreground @lg:block">{issue.assignee?.name ?? "Unassigned"}</span>
      </div>
      {issue.blockers.length > 0 && <BlockerList blockers={issue.blockers} className="pl-27" />}
    </li>
  );
}

/** Every open issue nobody has queued yet, grouped by what blocks it, live. */
export function Backlog({ backlog, repos, repo }: { backlog: Feed<BacklogIssueRow>; repos: Feed<RepoSettingsRow>; repo: string | null }) {
  const { repos: registry, status, error } = usePanelRepos(repos);
  const reposHealth = useMemo(() => ({ status, error }), [status, error]);
  return <BacklogBody backlog={backlog} registry={registry} reposHealth={reposHealth} repo={repo} />;
}

/** Apart from Backlog, so a registry write that leaves the repo names and flags alone renders nothing here. */
const BacklogBody = memo(function BacklogBody({
  backlog,
  registry,
  reposHealth,
  repo: currentRepo,
}: {
  backlog: Feed<BacklogIssueRow>;
  registry: readonly PanelRepo[];
  reposHealth: FeedHealth;
  repo: string | null;
}) {
  const { rows, ...backlogHealth } = useBacklog(backlog);
  const { status, error } = worstFeed([backlogHealth, reposHealth]);
  const options = useMemo(() => repoOptions(registry, rows), [registry, rows]);
  const repoLabels = useRepoLabels(options);
  const [choice, pick] = useRepoFilter(currentRepo);
  const repo = options.some((o) => o.repo === choice) ? choice : null;
  const shown = useMemo(() => (repo ? rows.filter((r) => r.repo === repo) : rows), [rows, repo]);
  const groups = useMemo(
    () => GROUPS.map((group) => ({ ...group, issues: shown.filter((i) => backlogKind(i.blockers) === group.kind).sort(byKey) })).filter((g) => g.issues.length > 0),
    [shown],
  );

  return (
    <>
      <PanelHeader title="Backlog" actions={options.length > 0 && <RepoSelect options={options} value={repo} onChange={pick} />} />
      <div className="@container min-h-0 flex-1 overflow-y-auto">
        {groups.length === 0 ? (
          <div className="p-5">
            <Empty className="border">
              <EmptyHeader>
                <EmptyTitle>The backlog is empty.</EmptyTitle>
                <EmptyDescription>Open issues of your repositories that nobody has queued for the factory show here, with what blocks each.</EmptyDescription>
              </EmptyHeader>
            </Empty>
          </div>
        ) : (
          groups.map((group) => (
            <section key={group.label} aria-label={group.label}>
              <h2 className="sticky top-0 z-10 flex items-center gap-2 border-b bg-background px-4 py-2 text-xs font-medium text-muted-foreground @3xl:px-5">
                <span className={cn("size-2 rounded-full", group.dot)} />
                {group.label}
                <span className="tabular-nums text-faint">{group.issues.length}</span>
              </h2>
              <ul>
                {group.issues.map((issue) => (
                  <IssueRow key={issue.id} issue={issue} repoLabels={repoLabels} />
                ))}
              </ul>
            </section>
          ))
        )}
      </div>
      <PanelFooter status={status} error={error} summary={`${shown.length} ${shown.length === 1 ? "issue" : "issues"}`} />
    </>
  );
});
