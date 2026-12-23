"use client";

import { ExternalLinkIcon } from "lucide-react";
import type { ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import type { MachineRow, RepoSettingsRow } from "@/db/schema";
import type { PanelJobRow } from "@/lib/panel-jobs";
import { parseDemo, repoDemo, type DemoRecord } from "@/lib/demo";
import type { MainHead, PullRequest, PullRequestState } from "@/lib/github-activity";
import { parseDetail } from "@/lib/onboarding";
import { RECIPE_PATH } from "@/lib/recipe";
import { cn } from "@/lib/utils";
import { STAGE_META } from "./stages";
import { ShortTime } from "./time";
import { useTryDemo } from "./try-demo";

type BadgeVariant = "success" | "info" | "warning" | "error" | "outline";

const STATUS: Record<DemoRecord["status"] | "none", { label: string; variant: BadgeVariant }> = {
  none: { label: "Not running", variant: "outline" },
  starting: { label: "Starting", variant: "info" },
  running: { label: "Running", variant: "success" },
  stopping: { label: "Stopping", variant: "info" },
  stopped: { label: "Stopped", variant: "outline" },
  failed: { label: "Failed", variant: "error" },
};

function Stat({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="min-w-0 truncate text-sm">{children}</dd>
    </div>
  );
}

const short = (sha: string) => <span className="font-mono">{sha.slice(0, 7)}</span>;

const PR_STATE: Record<PullRequestState, { label: string; dot: string }> = {
  open: { label: "Open", dot: STAGE_META.pr.dot },
  merged: { label: "Merged", dot: STAGE_META.merged.dot },
  closed: { label: "Closed", dot: STAGE_META.failed.dot },
};

/** The newest PR to show: GitHub's, which includes PRs opened outside the factory, else the factory's own. */
function newestPr(lastPr: PullRequest | undefined, jobs: readonly PanelJobRow[], fromJobs: PanelJobRow | undefined) {
  if (lastPr) {
    const job = lastPr.factory ? jobs.find((j) => j.pr_url === lastPr.url) : undefined;
    const stage = job ? { ...STAGE_META[job.stage], at: job.stage_at } : { ...PR_STATE[lastPr.state], at: lastPr.at };
    return { url: lastPr.url, number: String(lastPr.number), title: lastPr.title, stage, outside: lastPr.factory ? null : lastPr.author };
  }
  if (!fromJobs?.pr_url) return null;
  return {
    url: fromJobs.pr_url,
    number: /\/pull\/(\d+)/.exec(fromJobs.pr_url)?.[1] ?? null,
    title: fromJobs.title,
    stage: { ...STAGE_META[fromJobs.stage], at: fromJobs.stage_at },
    outside: null,
  };
}

/**
 * Try demo for a repository: the repo's own section in its detail, with the Try demo button, where
 * the demo is, the version it runs, and the repo's last PR and push to its default branch. The demo
 * runs the default branch's head, so it shows the repo as it is now, merges made outside the factory
 * included. It rides on a job's record and runner (see repoDemo), so it shows on that job too.
 */
export function RepoDemoSection({
  row,
  jobs,
  machines,
  head,
  lastPr,
}: {
  row: RepoSettingsRow;
  jobs: readonly PanelJobRow[];
  machines: readonly MachineRow[];
  /** The default branch's newest head GitHub reported. */
  head: MainHead | undefined;
  /** The repo's newest PR GitHub reported, from the factory or not. */
  lastPr: PullRequest | undefined;
}) {
  const summary = repoDemo(jobs, row.repo);
  const job = summary?.job;
  const machineName = job?.machine_id ? (machines.find((m) => m.id === job.machine_id)?.name ?? job.machine_id) : null;
  const { button, status } = useTryDemo(job, machineName, { titled: false, target: "main" });
  const demo = job ? parseDemo(job.demo) : null;
  const badge = STATUS[demo?.status ?? "none"];
  const recipe = parseDetail(row.onboarding_detail).recipe;
  const branch = head?.branch ?? "main";

  const version = (() => {
    if (demo?.status === "running") {
      const what = demo.source === "main" ? branch : demo.source === "merged" ? "merge commit" : "PR head";
      return <>{short(demo.head)} · {what}</>;
    }
    if (head) return <>{short(head.sha)} · {branch}</>;
    return <span className="text-muted-foreground">No push seen yet</span>;
  })();

  const pr = newestPr(lastPr, jobs, summary?.lastPr);
  const updatedAt = head?.at ?? summary?.mergedAt ?? null;

  return (
    <div className={cn("flex flex-col gap-3 pt-4", !status && "pb-4")}>
      <div className="flex flex-wrap items-center gap-2 px-4.5">
        <h3 className="text-sm font-medium">Demo</h3>
        <Badge variant={badge.variant} size="sm">
          {badge.label}
        </Badge>
        <span className="ml-auto">{button}</span>
      </div>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-3 px-4.5">
        <Stat label="Version">{version}</Stat>
        <Stat label="Runs on">{machineName ?? <span className="text-muted-foreground">The job&apos;s runner</span>}</Stat>
        <Stat label="Last pull request">
          {pr ? (
            <a href={pr.url} target="_blank" rel="noreferrer" title={pr.title} className="inline-flex max-w-full items-center gap-1 underline-offset-2 hover:underline">
              <span className="truncate">
                {pr.number ? `#${pr.number} ` : ""}
                {pr.title}
              </span>
              <ExternalLinkIcon className="size-3 shrink-0" />
            </a>
          ) : (
            <span className="text-muted-foreground">None yet</span>
          )}
        </Stat>
        <Stat label={pr && pr.outside !== null ? "Its state" : "Its stage"}>
          {pr ? (
            <span className="inline-flex items-center gap-1.5" title={pr.outside !== null ? `Opened outside the factory${pr.outside ? ` by ${pr.outside}` : ""}` : undefined}>
              <span className={cn("size-2 shrink-0 rounded-full", pr.stage.dot)} />
              {pr.stage.label}
              {pr.stage.at && (
                <span className="text-muted-foreground">
                  · <ShortTime date={pr.stage.at} />
                </span>
              )}
              {pr.outside !== null && <span className="text-muted-foreground">· outside the factory</span>}
            </span>
          ) : (
            <span className="text-muted-foreground">None</span>
          )}
        </Stat>
        <Stat label={`${branch} updated`}>
          {updatedAt ? <ShortTime date={updatedAt} /> : <span className="text-muted-foreground">None yet</span>}
        </Stat>
        <Stat label="Demo command">
          {recipe ? (
            recipe.demo ? (
              <span title={recipe.demo.command} className="font-mono text-xs">
                {recipe.demo.url ?? "Opens a window"}
              </span>
            ) : (
              <span className="text-warning" title={`${RECIPE_PATH} has no "demo" command, so a demo fails until one is added.`}>
                Not in the recipe
              </span>
            )
          ) : (
            <span className="text-muted-foreground">Read from {RECIPE_PATH} at launch</span>
          )}
        </Stat>
      </dl>
      {status}
    </div>
  );
}
