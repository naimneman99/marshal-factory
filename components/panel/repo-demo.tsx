"use client";

import { ExternalLinkIcon } from "lucide-react";
import type { ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import type { JobRow, MachineRow, RepoSettingsRow } from "@/db/schema";
import { demoSource, parseDemo, prNumber, repoDemo, type DemoRecord } from "@/lib/demo";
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

/**
 * Try demo for a repository: the repo's own section in its detail, with the Try demo button, where
 * the demo is, the version it runs, and the repo's last PR and merge. The demo is a job's (see
 * repoDemo), so it runs on that job's runner and shows on the job too.
 */
export function RepoDemoSection({ row, jobs, machines }: { row: RepoSettingsRow; jobs: readonly JobRow[]; machines: readonly MachineRow[] }) {
  const summary = repoDemo(jobs, row.repo);
  const job = summary?.job;
  const machineName = job?.machine_id ? (machines.find((m) => m.id === job.machine_id)?.name ?? job.machine_id) : null;
  const { button, status } = useTryDemo(job, machineName, { titled: false });
  const demo = job ? parseDemo(job.demo) : null;
  const badge = STATUS[demo?.status ?? "none"];
  const recipe = parseDetail(row.onboarding_detail).recipe;

  const version = (() => {
    if (!job) return <span className="text-muted-foreground">No pull request yet</span>;
    if (demo?.status === "running") return <>{short(demo.head)} · {demo.source === "merged" ? "merge commit" : "PR head"}</>;
    const source = demoSource(job);
    return source.kind === "merged" ? <>{short(source.sha)} · merge commit</> : <>PR head of {job.key}</>;
  })();

  const lastPr = summary?.lastPr;
  const number = lastPr?.pr_url ? prNumber(lastPr.pr_url) : null;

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
          {lastPr?.pr_url ? (
            <a href={lastPr.pr_url} target="_blank" rel="noreferrer" title={lastPr.title} className="inline-flex max-w-full items-center gap-1 underline-offset-2 hover:underline">
              <span className="truncate">
                {number ? `#${number} ` : ""}
                {lastPr.title}
              </span>
              <ExternalLinkIcon className="size-3 shrink-0" />
            </a>
          ) : (
            <span className="text-muted-foreground">None yet</span>
          )}
        </Stat>
        <Stat label="Its stage">
          {lastPr ? (
            <span className="inline-flex items-center gap-1.5">
              <span className={cn("size-2 shrink-0 rounded-full", STAGE_META[lastPr.stage].dot)} />
              {STAGE_META[lastPr.stage].label}
              {lastPr.stage_at && (
                <span className="text-muted-foreground">
                  · <ShortTime date={lastPr.stage_at} />
                </span>
              )}
            </span>
          ) : (
            <span className="text-muted-foreground">None</span>
          )}
        </Stat>
        <Stat label="Last merge">
          {summary?.mergedAt ? <ShortTime date={summary.mergedAt} /> : <span className="text-muted-foreground">None yet</span>}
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
