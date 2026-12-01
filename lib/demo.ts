import { z } from "zod";
import type { JobRow } from "../db/schema";
import { isFinished } from "./archive";

// Review demo: the owner launches a job's in-review version from its detail. The job's runner checks
// the PR head out in a throwaway worktree on its own machine and runs the recipe's demo command there
// (a desktop app opens a window on that machine; a web app answers on a localhost URL). One demo per
// job, kept in jobs.demo, until the owner stops it or the job merges or closes. Pure, so the panel,
// the actions, the runner and the regressions share the rules.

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

type DemoJob = Pick<JobRow, "stage" | "pr_url">;

/** A demo is offered once the job has a PR open, until it merges or fails (a closed PR fails the job). */
export const demoAvailable = (job: DemoJob) => job.pr_url !== null && !isFinished(job.stage);

/** Why a demo can't start for this job, or null when it can. */
export function demoRefusal(job: DemoJob): string | null {
  if (job.pr_url === null) return "This job has no pull request yet.";
  if (isFinished(job.stage)) return `This job is ${job.stage}; its demo is no longer offered.`;
  return null;
}

/** The recipe's demo url for the port the runner picked. */
export const demoUrl = (template: string | undefined, port: number) => template?.replaceAll("$PORT", String(port)).replaceAll("${PORT}", String(port));

/** Kinds of the panel's two demo requests. */
export const DEMO_ACTIONS = { start: "start_demo", stop: "stop_demo" } as const;
export type DemoAction = keyof typeof DEMO_ACTIONS;

/** How many log lines a failed demo keeps for the panel. */
export const DEMO_LOG_LINES = 40;
