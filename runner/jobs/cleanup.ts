import { db } from "../../db/client";
import { jobs } from "../../db/schema";
import { cleanupRepo, cleanupSubagentWorktrees } from "../../lib/worktrees";
import { config } from "../config";

export async function cleanup(dryRun = false) {
  const all = await db.select().from(jobs);
  const byKey = new Map(all.map((j) => [j.key, j]));
  // One after the other: both edit the same repo's worktree list and refs, and git locks them.
  // Each on its own, so a repo GitHub or T3 cannot answer for still gets its subagent worktrees cleaned.
  const reports = [];
  const errors: { repo: string; step: string; error: string }[] = [];
  const steps = [
    ["factory", (repo: string) => cleanupRepo(repo, byKey, config.factory.cleanupGraceDays, { dryRun })],
    ["subagents", (repo: string) => cleanupSubagentWorktrees(repo, config.factory.subagentIdleHours, { dryRun })],
  ] as const;
  for (const repo of config.factory.repos) {
    for (const [step, clean] of steps) {
      try {
        reports.push(await clean(repo));
      } catch (error) {
        errors.push({ repo, step, error: error instanceof Error ? error.message : String(error) });
      }
    }
  }
  return {
    removed: reports.flatMap((r) => r.removed),
    held: reports.flatMap((r) => r.held),
    archive: reports.flatMap((r) => r.archive),
    errors,
  };
}
