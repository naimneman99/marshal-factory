import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { db } from "../db/client";
import { jobs, repoSettings, type JobRow } from "../db/schema";
import { DEMO_LOG_LINES, demoRefusal, demoSource, demoUrl, parseDemo, type DemoRecord, type DemoTarget } from "../lib/demo";
import { exec } from "../lib/exec";
import { parseDetail } from "../lib/onboarding";
import { stateDir } from "../lib/outbox";
import { parseRecipe, RECIPE_PATH, type Recipe } from "../lib/recipe";
import type { JobId } from "../lib/sources/shapes";
import { thisMachine } from "./heartbeat";
import { factoryCheckouts } from "./jobs/claims";

// Try demo on the runner's machine. Each job's demo lives under its own folder: a detached
// worktree at the PR head, the script that runs the recipe's setup and demo command there, its log,
// and the pid of the script's process group. The runner only ever signals a group whose leader still
// runs that job's script, so a recycled pid or a process the owner started is never touched.

export const demoRuntime = {
  /** Under the state dir, never ~/.local/share/marshal-factory: that is the link to the live checkout. */
  root: join(stateDir(), "demos"),
  /** How long a stopped demo gets to exit before its group is killed. */
  graceMs: 5_000,
  /** This machine's checkouts by GitHub repo; regressions point it at a fixture. */
  checkouts: (): Promise<Map<string, string>> => factoryCheckouts(),
};

const paths = (key: string) => {
  const dir = join(demoRuntime.root, key);
  return { dir, worktree: join(dir, "worktree"), script: join(dir, "demo.sh"), log: join(dir, "demo.log"), pid: join(dir, "demo.pid") };
};

const git = async (cwd: string, args: string[], timeoutMs = 120_000) =>
  (await exec("git", args, { cwd, timeoutMs, maxBuffer: 16 * 1024 * 1024 })).stdout.trim();

const now = () => new Date().toISOString();

async function loadJob(jobId: JobId) {
  const [job] = await db.select().from(jobs).where(eq(jobs.id, jobId));
  return job;
}

const record = (jobId: JobId, demo: DemoRecord) => db.update(jobs).set({ demo }).where(eq(jobs.id, jobId));

/** The last lines of the demo's log, for a failure the owner reads on the job. */
export function logTail(key: string) {
  try {
    return readFileSync(paths(key).log, "utf8").trimEnd().split("\n").slice(-DEMO_LOG_LINES).join("\n");
  } catch {
    return undefined;
  }
}

/** A port nothing listens on right now; the demo binds it a moment later. */
export function freePort() {
  return new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => (address && typeof address === "object" ? resolve(address.port) : reject(new Error("no port"))));
    });
  });
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** The pid of the job's demo group while its leader still runs this job's script, else null. */
export async function demoPid(key: string): Promise<number | null> {
  const { pid: pidFile, script } = paths(key);
  let pid: number;
  try {
    pid = Number(readFileSync(pidFile, "utf8").trim());
  } catch {
    return null;
  }
  if (!Number.isInteger(pid) || pid <= 1 || !alive(pid)) return null;
  const args = await exec("ps", ["-o", "args=", "-p", String(pid)]).then((r) => r.stdout, () => "");
  return args.includes(script) ? pid : null;
}

/** Stops the job's demo group, if one runs: TERM, then KILL after the grace period. */
async function killDemo(key: string) {
  const pid = await demoPid(key);
  rmSync(paths(key).pid, { force: true });
  if (pid === null) return false;
  const signal = (name: NodeJS.Signals) => {
    try {
      process.kill(-pid, name);
    } catch {
      // Already gone.
    }
  };
  signal("SIGTERM");
  const deadline = Date.now() + demoRuntime.graceMs;
  while (alive(pid) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 200));
  signal("SIGKILL");
  return true;
}

async function removeWorktree(checkout: string | undefined, key: string) {
  const { worktree } = paths(key);
  if (checkout) await git(checkout, ["worktree", "remove", "--force", worktree]).catch(() => undefined);
  rmSync(worktree, { recursive: true, force: true });
  if (checkout) await git(checkout, ["worktree", "prune"]).catch(() => undefined);
}

async function checkoutFor(repo: string) {
  for (const [name, path] of await demoRuntime.checkouts()) if (name.toLowerCase() === repo.toLowerCase()) return path;
  return undefined;
}

const prNumber = (url: string) => /\/pull\/(\d+)/.exec(url)?.[1];

/**
 * One line per setup command, then the demo; the first failure ends the script. They run in a
 * subshell, so a command that execs replaces the subshell and the group's leader stays this script,
 * which is how demoPid knows the group is the job's demo.
 */
export function demoScript(worktree: string, setup: readonly string[], command: string) {
  return ["#!/bin/bash", `cd ${JSON.stringify(worktree)} || exit 1`, "(", "set -eo pipefail", ...setup, command, ")", ""].join("\n");
}

function readRecipe(dir: string) {
  try {
    return readFileSync(join(dir, RECIPE_PATH), "utf8");
  } catch {
    return undefined;
  }
}

/**
 * The recipe on origin's default branch, for a commit made before the repo had one: how to run the
 * app rarely depends on the commit, so an older version still gets its demo once the recipe lands.
 * Without one there either, onboarding's stored recipe stands in until its recipe PR merges.
 */
async function defaultBranchRecipe(checkout: string, key: string) {
  const ref = `refs/marshal-demo/${key}-default`;
  try {
    await git(checkout, ["fetch", "--quiet", "origin", `+HEAD:${ref}`], 180_000);
    return await git(checkout, ["show", `${ref}:${RECIPE_PATH}`]);
  } catch {
    return undefined;
  }
}

/** The recipe onboarding wrote for the repo, kept while its recipe PR is not merged yet. */
async function onboardingRecipe(repo: string) {
  const [row] = await db.select({ detail: repoSettings.onboarding_detail }).from(repoSettings).where(sql`lower(${repoSettings.repo}) = lower(${repo})`);
  return row ? parseDetail(row.detail).recipe : undefined;
}

/** What the runner did with a start or stop, for the intent's result. */
export type DemoOutcome = { demo: DemoRecord["status"]; message?: string; head?: string };

async function fail(job: JobRow, message: string, head?: string): Promise<DemoOutcome> {
  const log = logTail(job.key);
  await record(job.id, { status: "failed", message, at: now(), ...(head && { head }), ...(log && { log }) });
  return { demo: "failed", message };
}

/**
 * Starts the job's demo at its merge commit once merged, else its PR's current head, or with target
 * main at origin's default branch head, replacing one already running: fetches the commit,
 * checks it out in the demo worktree, reads the recipe there and runs setup and the demo command in
 * a detached process group with PORT set. Every refusal is stored on the job for the panel.
 */
export async function startDemo(jobId: JobId, target: DemoTarget = "job"): Promise<DemoOutcome> {
  const job = await loadJob(jobId);
  if (!job) return { demo: "failed", message: `No job ${jobId}.` };
  try {
    const refusal = demoRefusal(job);
    if (refusal) return await fail(job, refusal);
    const checkout = await checkoutFor(job.repo);
    if (!checkout) return await fail(job, `This machine has no checkout of ${job.repo} in factory.repos.`);
    const pr = prNumber(job.pr_url!);
    if (!pr) return await fail(job, `Can't read a PR number from ${job.pr_url}.`);

    const { dir, worktree, script, log, pid: pidFile } = paths(job.key);
    await killDemo(job.key);
    await removeWorktree(checkout, job.key);
    mkdirSync(dir, { recursive: true });
    const ref = `refs/marshal-demo/${job.key}`;
    const jobSource = demoSource(job);
    const source = target === "main" ? ({ kind: "main" } as const) : jobSource;
    const wanted = source.kind === "main" ? "HEAD" : source.kind === "merged" ? source.sha : `refs/pull/${pr}/head`;
    await git(checkout, ["fetch", "--quiet", "origin", `+${wanted}:${ref}`], 180_000);
    const head = await git(checkout, ["rev-parse", ref]);
    await git(checkout, ["worktree", "add", "--force", "--detach", worktree, head]);

    const text = readRecipe(worktree) ?? (await defaultBranchRecipe(checkout, job.key));
    let recipe: Recipe;
    if (text !== undefined) {
      const parsed = parseRecipe(text);
      if (!parsed.ok) return await fail(job, parsed.error, head);
      recipe = parsed.recipe;
    } else {
      const stored = await onboardingRecipe(job.repo);
      if (!stored) {
        const what = source.kind === "main" ? "the default branch's head" : source.kind === "merged" ? "the merge commit" : "the PR head";
        return await fail(
          job,
          `Neither ${what}, the default branch nor onboarding has ${RECIPE_PATH}, so there is no demo command to run. Onboard the repo from Repositories, or merge its recipe.`,
          head,
        );
      }
      recipe = stored;
    }
    const demo = recipe.demo;
    if (!demo) return await fail(job, `${RECIPE_PATH} has no "demo" command. Add one, such as {"command": "bun dev --port $PORT", "url": "http://localhost:$PORT"}.`, head);

    const port = await freePort();
    writeFileSync(script, demoScript(worktree, recipe.setup, demo.command), { mode: 0o755 });
    const out = openSync(log, "w");
    const child = spawn("bash", [script], { cwd: worktree, detached: true, stdio: ["ignore", out, out], env: { ...process.env, PORT: String(port) } });
    closeSync(out);
    const pid = await new Promise<number>((resolve, reject) => {
      child.once("spawn", () => resolve(child.pid!));
      child.once("error", reject);
    });
    writeFileSync(pidFile, String(pid));
    child.once("exit", (code, signal) => void demoExited(job.id, job.key, pid, code, signal));
    child.unref();

    const machine = await thisMachine();
    const url = demoUrl(demo.url, port);
    await record(job.id, { status: "running", machine: machine.id, head, pid, ...(url && { url }), source: source.kind, startedAt: now() });
    return { demo: "running", head };
  } catch (error) {
    return fail(job, `The demo could not start: ${String(error)}`);
  }
}

/** A demo that ended on its own: a clean exit is stopped, anything else failed with its log. A stop the runner made has already moved the record on. */
export async function demoExited(jobId: JobId, key: string, pid: number, code: number | null, signal: NodeJS.Signals | null) {
  const job = await loadJob(jobId);
  const demo = parseDemo(job?.demo);
  if (!job || demo?.status !== "running" || demo.pid !== pid) return;
  rmSync(paths(key).pid, { force: true });
  if (code === 0) await record(jobId, { status: "stopped", reason: "The demo exited.", at: now(), head: demo.head });
  else await fail(job, `The demo exited with ${signal ? `signal ${signal}` : `code ${code}`}.`, demo.head);
}

/** Stops the job's demo, if this machine runs one, and removes its worktree. */
export async function stopDemo(jobId: JobId, reason: string): Promise<DemoOutcome> {
  const job = await loadJob(jobId);
  if (!job) return { demo: "stopped", message: `No job ${jobId}.` };
  const before = parseDemo(job.demo);
  // Moved off running first, so the exit handler sees a stop it did not cause and leaves the record.
  const head = before && "head" in before ? before.head : undefined;
  await record(job.id, { status: "stopped", reason, at: now(), ...(head && { head }) });
  await killDemo(job.key);
  await removeWorktree(await checkoutFor(job.repo), job.key);
  return { demo: "stopped", message: reason };
}

/**
 * Each tick, for the demos this machine holds: a demo whose process is gone (a runner restart takes
 * its demos with it) is recorded as ended. A merge or close leaves a demo running; the owner stops it.
 */
export async function reconcileDemos() {
  const me = (await thisMachine()).id;
  const held = await db
    .select()
    .from(jobs)
    .where(and(sql`${jobs.demo}->>'status' = 'running'`, sql`${jobs.demo}->>'machine' = ${me}`));
  const done: string[] = [];
  for (const job of held) {
    const demo = parseDemo(job.demo);
    if (demo?.status !== "running") continue;
    if ((await demoPid(job.key)) === null) {
      await fail(job, "The demo is no longer running; the runner may have restarted. Start it again.", demo.head);
      done.push(`${job.key}: gone`);
    }
  }
  return done;
}
