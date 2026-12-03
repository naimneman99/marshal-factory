import { z } from "zod";
import type { JobRow } from "../db/schema";
import { mergeDecisionSchema } from "./merge-decision";

// Try demo: the owner runs a job's version of the project from its detail or its inbox item, from its
// first PR on: the PR head while it is in review, the merge commit once it merged (the PR head when
// the merge isn't recorded). A repository's own Try demo runs its default branch's head instead, so
// it shows the repo as it is now, merges made outside the factory included. The job's runner checks that commit out in a throwaway worktree on its
// own machine and runs the recipe's demo command there (a desktop app opens a window on that machine;
// a web app answers on a localhost URL). One demo per job, kept in jobs.demo, until the owner stops
// it. Pure, so the panel, the actions, the runner and the regressions share the rules.

/** Where a demo is. The runner owns every move except the panel's own `starting` and `stopping`. */
export const demoRecordSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("starting"), requestedAt: z.string() }),
  z.object({
    status: z.literal("running"),
    machine: z.string(),
    head: z.string(),
    pid: z.number().int().positive(),
    /** The recipe's demo url with $PORT filled in; absent for a demo that opens a window. */
    url: z.string().optional(),
    /** What head is: the PR head, a merged job's merge commit, or the default branch's head. Absent on demos started before it was kept. */
    source: z.enum(["pr", "merged", "main"]).optional(),
    startedAt: z.string(),
  }),
  z.object({ status: z.literal("stopping"), requestedAt: z.string(), machine: z.string().optional() }),
  z.object({ status: z.literal("stopped"), reason: z.string(), at: z.string(), head: z.string().optional() }),
  z.object({ status: z.literal("failed"), message: z.string(), at: z.string(), log: z.string().optional(), head: z.string().optional() }),
]);
export type DemoRecord = z.infer<typeof demoRecordSchema>;

/** The stored record, or null for none or one this code can't read. */
export const parseDemo = (value: unknown): DemoRecord | null => demoRecordSchema.safeParse(value).data ?? null;

/** Whether a demo is up or on its way up, so the runner owns a process for it. */
export const isDemoLive = (demo: DemoRecord | null) => demo?.status === "starting" || demo?.status === "running";

type DemoJob = Pick<JobRow, "pr_url">;

/** A demo is offered once the job has opened a PR, and stays offered after it merges or closes. */
export const demoAvailable = (job: DemoJob) => job.pr_url !== null;

/** Why a demo can't start for this job, or null when it can. */
export const demoRefusal = (job: DemoJob): string | null => (job.pr_url === null ? "This job has no pull request yet, so there is nothing to demo." : null);

/** The commit a demo runs: the factory's merge commit for a merged job, else the PR head. */
export function demoSource(job: Pick<JobRow, "stage" | "merge_decision">): { kind: "merged"; sha: string } | { kind: "pr" } {
  const sha = job.stage === "merged" ? mergeDecisionSchema.safeParse(job.merge_decision).data?.merged?.sha : undefined;
  return sha ? { kind: "merged", sha } : { kind: "pr" };
}

/** The recipe's demo url for the port the runner picked. */
export const demoUrl = (template: string | undefined, port: number) => template?.replaceAll("$PORT", String(port)).replaceAll("${PORT}", String(port));

/**
 * What a start asks to run: the job's own version (demoSource), or the repo's default branch head,
 * which the repository's Try demo asks for. It rides on the start_demo intent's detail.
 */
export type DemoTarget = "job" | "main";
export const parseDemoTarget = (detail: string | null | undefined): DemoTarget => (detail === "main" ? "main" : "job");

/** Kinds of the panel's two demo requests. */
export const DEMO_ACTIONS = { start: "start_demo", stop: "stop_demo" } as const;
export type DemoAction = keyof typeof DEMO_ACTIONS;

/** How many log lines a failed demo keeps for the panel. */
export const DEMO_LOG_LINES = 40;

type RepoDemoJob = Pick<JobRow, "repo" | "pr_url" | "stage" | "stage_at" | "claimed_at" | "demo" | "merge_decision">;

const lastMoved = (job: Pick<JobRow, "stage_at" | "claimed_at">) => (job.stage_at ?? job.claimed_at).getTime();

/**
 * What a repository's detail shows for Try demo, from its jobs. The demo runs the default branch's
 * head on one job's runner and record: the job whose demo is up or on its way, so the repo shows it
 * and can stop it; else the newest merged job; else the newest job with a PR. Null before the
 * repo's first factory PR. lastPr is the newest PR the factory opened there.
 */
export function repoDemo<J extends RepoDemoJob>(jobs: readonly J[], repo: string) {
  const withPr = jobs.filter((j) => j.repo === repo && j.pr_url !== null);
  if (withPr.length === 0) return null;
  const byMove = [...withPr].sort((a, b) => lastMoved(b) - lastMoved(a));
  const lastMerged = byMove.find((j) => j.stage === "merged") ?? null;
  const live = byMove.find((j) => {
    const status = parseDemo(j.demo)?.status;
    return status === "starting" || status === "running" || status === "stopping";
  });
  const lastPr = [...withPr].sort((a, b) => b.claimed_at.getTime() - a.claimed_at.getTime())[0]!;
  const mergedAt = lastMerged && (mergeDecisionSchema.safeParse(lastMerged.merge_decision).data?.merged?.at ?? lastMerged.stage_at?.toISOString());
  return { job: live ?? lastMerged ?? byMove[0]!, lastPr, lastMerged, mergedAt: mergedAt ? new Date(mergedAt) : null };
}

/** The PR number in a GitHub pull request URL, or null. */
export const prNumber = (url: string) => /\/pull\/(\d+)/.exec(url)?.[1] ?? null;
