import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { CONFIG_PATH } from "./config";

// What scripts/rollout.ts reads besides git: the commit it last rolled out, the CI verdict on the
// commit it is about to pull, and the runner log after a restart.

/** The last commit a rollout finished with, next to the config. */
export const ROLLOUT_PATH = join(dirname(CONFIG_PATH), "rollout.json");

/** `skippedChecks` marks a rollout made with --skip-checks, past the CI gate. */
export const rolloutSchema = z.object({ commit: z.string().min(1), at: z.string(), skippedChecks: z.literal(true).optional() });
export type Rollout = z.infer<typeof rolloutSchema>;

/** The recorded rollout, or null when none finished yet or the record is unreadable. */
export function readRollout(path = ROLLOUT_PATH): Rollout | null {
  if (!existsSync(path)) return null;
  try {
    return rolloutSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return null;
  }
}

/**
 * The files among `changed` that a bundle with these inputs is built from. A dependency counts
 * through bun.lock and package.json, since a bundle input under node_modules has no history.
 */
export function touchedInputs(changed: readonly string[], inputs: readonly string[]) {
  const watched = new Set(inputs.filter((p) => !p.includes("node_modules/")));
  if (inputs.some((p) => p.includes("node_modules/"))) for (const p of ["bun.lock", "package.json"]) watched.add(p);
  return changed.filter((p) => watched.has(p));
}

/** The check .github/workflows/factory-checks.yml reports: the recipe's checks, run on GitHub's machines. */
export const CHECK_NAME = "factory-checks";

export type CheckState =
  | { state: "passed" }
  | { state: "failed"; conclusion: string; url: string }
  | { state: "pending"; status: string }
  | { state: "absent" };

const checkRunsSchema = z.object({
  check_runs: z.array(z.object({ name: z.string(), status: z.string(), conclusion: z.string().nullable(), html_url: z.string() })),
});

/**
 * The factory-checks verdict on a commit, from GitHub's check-runs response for it. Only `success`
 * passes: a skipped or cancelled run checked nothing. With several runs, one still going makes it
 * pending and any that did not succeed makes it failed.
 */
export function checkState(response: unknown): CheckState {
  const runs = checkRunsSchema.parse(response).check_runs.filter((r) => r.name === CHECK_NAME);
  if (runs.length === 0) return { state: "absent" };
  const going = runs.find((r) => r.status !== "completed");
  if (going) return { state: "pending", status: going.status };
  const bad = runs.find((r) => r.conclusion !== "success");
  if (bad) return { state: "failed", conclusion: bad.conclusion ?? "none", url: bad.html_url };
  return { state: "passed" };
}

/** Why a rollout of this commit stops at the CI gate, or null when it may go on. */
export function checkRefusal(sha: string, check: CheckState): string | null {
  const commit = sha.slice(0, 7);
  switch (check.state) {
    case "passed":
      return null;
    case "failed":
      return `${commit}'s ${CHECK_NAME} run concluded ${check.conclusion}: ${check.url}`;
    case "pending":
      return `${commit}'s ${CHECK_NAME} run is ${check.status}; rerun the rollout once it passed`;
    case "absent":
      return `${commit} has no ${CHECK_NAME} run, so nothing witnessed its checks`;
  }
}

export type StartupVerdict = { state: "waiting" } | { state: "clean"; at: string } | { state: "failed"; why: string };

const logLineSchema = z.object({ at: z.string(), event: z.string(), result: z.unknown().optional() }).loose();

/** The steps of a tick or reconcile result that returned an error instead of their result. */
const failedSteps = (result: unknown) =>
  result && typeof result === "object" ? Object.entries(result).filter(([, v]) => v && typeof v === "object" && "error" in v).map(([k]) => k) : [];

/**
 * How the runner came up, from the log lines written since it was restarted: clean at its first
 * tick after `start` when neither that tick nor the startup reconcile had a failed step and no
 * step errored in between. A second `start` means it crashed and launchd or systemd started it again.
 */
export function startupVerdict(lines: readonly string[]): StartupVerdict {
  let started = false;
  for (const line of lines) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    const entry = logLineSchema.safeParse(parsed);
    if (!entry.success) continue;
    const { event, at, result } = entry.data;
    if (event === "start") {
      if (started) return { state: "failed", why: `the runner started again at ${at} before its first tick` };
      started = true;
      continue;
    }
    if (!started) continue;
    if (event.endsWith(":error") || event.endsWith(":late-error") || event === "unhandledRejection") return { state: "failed", why: line };
    if (event === "reconcile" || event === "tick") {
      const failed = failedSteps(result);
      if (failed.length > 0) return { state: "failed", why: `${event} at ${at} failed in ${failed.join(", ")}: ${line}` };
      if (event === "tick") return { state: "clean", at };
    }
  }
  return { state: "waiting" };
}
