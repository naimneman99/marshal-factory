import { homedir } from "node:os";
import { join } from "node:path";
import type { Execution } from "./execution";
import type { JobHost } from "./host";

// An attempt's context as a read-only directory on the host its thread runs on. The thread finds it
// through one variable, so a per-job mount can take its place with no other change.

export const JOB_DIR_ENV = "FACTORY_JOB_DIR";

/** A sandbox runs one attempt, but the layout matches this machine's so both hosts hold the same tree. */
const SANDBOX_JOBS = "/work/jobs";
const localJobs = () => join(/* turbopackIgnore: true */ homedir(), ".cache/marshal-factory/jobs");

/** The attempt's directory where its thread runs; a retry is a new attempt, so it gets a new one. */
export function jobDir(execution: Execution, key: string, attempt: number) {
  switch (execution) {
    case "modal":
      return `${SANDBOX_JOBS}/${key}/a${attempt}`;
    case "local":
      return join(localJobs(), key, `a${attempt}`);
    default: {
      const never: never = execution;
      throw new Error(`unknown execution ${String(never)}`);
    }
  }
}

/**
 * Writes the files under `dir` on the host, then takes write access away from everyone. A launch
 * retried after a failure finds its own earlier tree read-only, so it hands write back and starts over.
 */
export async function writeJobDir(host: JobHost, dir: string, files: Record<string, string>) {
  const options = { timeoutMs: 30_000 };
  if (await host.exists(dir)) await host.run("chmod", ["-R", "u+w", dir], options);
  await host.remove(dir);
  await host.run("mkdir", ["-p", dir], options);
  for (const [path, text] of Object.entries(files)) await host.writeFile(`${dir}/${path}`, text);
  await host.run("chmod", ["-R", "a-w", dir], options);
}

/**
 * The argument that runs hooks/report.ts as the SessionStart hook that exports the directory. It is
 * wired without `async`, unlike the reporter, so the line is in CLAUDE_ENV_FILE before the session's
 * first Bash command.
 */
export const JOB_ENV_HOOK = "job-env";

/**
 * The line a local Claude Code session's SessionStart hook adds to CLAUDE_ENV_FILE, which Claude
 * Code sources before each Bash command: T3 serves every local thread from one process, so the
 * thread's env cannot carry its attempt's path. None where the env already has it, as a sandbox's
 * does, or where the launch wrote no directory for this branch's attempt.
 */
export function jobDirExport(env: Readonly<Record<string, string | undefined>>, job: { key: string; attempt: number } | undefined, exists: (path: string) => boolean) {
  if (!job || env[JOB_DIR_ENV] || !env.CLAUDE_ENV_FILE) return null;
  const dir = jobDir("local", job.key, job.attempt);
  return exists(dir) ? `export ${JOB_DIR_ENV}='${dir.replaceAll("'", `'\\''`)}'\n` : null;
}
