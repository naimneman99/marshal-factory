import { execFile, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { Client } from "pg";
import { z } from "zod";
import { endpointOf, TEST_BRANCH_ENV, TEST_ENDPOINT_ENV } from "./test-mode";

const exec = promisify(execFile);
// A branch a SIGKILL orphans still goes away on its own.
const EXPIRES_AFTER_MS = 2 * 3_600_000;
const contextFile = join(import.meta.dirname, "../.neon");

export function projectId() {
  const project =
    process.env.NEON_PROJECT_ID ??
    (existsSync(contextFile) ? z.object({ projectId: z.string() }).parse(JSON.parse(readFileSync(contextFile, "utf8"))).projectId : undefined);
  if (!project) throw new Error("set NEON_PROJECT_ID or run `neon set-context` so .neon names the project");
  return project;
}

const created = z.object({
  branch: z.object({ id: z.string(), name: z.string() }),
  endpoints: z.array(z.object({ id: z.string() })).min(1),
});

async function waitUntilReachable(url: string) {
  for (let attempt = 0; attempt < 30; attempt++) {
    const client = new Client({ connectionString: url.replace("sslmode=require", "sslmode=verify-full") });
    try {
      await client.connect();
      await client.query("select 1");
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    } finally {
      await client.end().catch(() => undefined);
    }
  }
  throw new Error("the test branch never became reachable");
}

export function spawnInherit(command: string, args: string[], env: NodeJS.ProcessEnv) {
  return new Promise<number>((resolve) => {
    const child = spawn(command, args, { env, stdio: "inherit" });
    child.on("close", (code) => resolve(code ?? 1));
  });
}

export type NeonBranch = {
  id: string;
  name: string;
  endpointId: string;
  /** The database values a process on this branch needs, to spread over its own env. */
  env: {
    DATABASE_URL: string;
    DATABASE_URL_UNPOOLED: string;
    NEON_BRANCH: string;
    [TEST_BRANCH_ENV]: string;
    [TEST_ENDPOINT_ENV]: string;
  };
  /** Deletes the branch; safe to call more than once. */
  remove: () => Promise<void>;
};

/**
 * Creates a branch of the project's default branch (production's data) named `<prefix>-<time>-<pid>`,
 * expiring in 2 h, waits until it answers, and migrates it to this checkout's schema. SIGINT and
 * SIGTERM delete it and exit 130; otherwise the caller owns it and calls `remove` when done.
 */
export async function createNeonBranch(prefix: string): Promise<NeonBranch> {
  const project = projectId();
  const neon = async (...args: string[]) =>
    (await exec("neon", [...args, "--project-id", project], { maxBuffer: 16 * 1024 * 1024 })).stdout;

  const name = `${prefix}-${new Date().toISOString().replace(/[:.]/g, "-")}-${process.pid}`;
  const { branch, endpoints } = created.parse(
    JSON.parse(
      await neon(
        "branches", "create",
        "--name", name,
        "--expires-at", new Date(Date.now() + EXPIRES_AFTER_MS).toISOString(),
        "--output", "json",
      ),
    ),
  );
  console.log(`created test branch ${branch.id} (${branch.name}), expires in 2 h`);

  // Every caller awaits the one deletion, so a second caller cannot exit while it is in flight.
  let removing: Promise<void> | undefined;
  const remove = () =>
    (removing ??= neon("branches", "delete", branch.id, "--output", "json").then(() => {
      console.log(`deleted test branch ${branch.id}`);
    }));
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => void remove().finally(() => process.exit(130)));
  }

  try {
    const urlFor = async (...flags: string[]) => (await neon("connection-string", branch.id, ...flags)).trim();
    const pooled = await urlFor("--pooled");
    const direct = await urlFor();
    await waitUntilReachable(direct);
    const endpointId = endpointOf(direct);
    if (endpointId !== endpoints[0]!.id) throw new Error("the connection string is not for the branch's endpoint");
    const env = {
      DATABASE_URL: pooled,
      DATABASE_URL_UNPOOLED: direct,
      NEON_BRANCH: branch.name,
      [TEST_BRANCH_ENV]: branch.id,
      [TEST_ENDPOINT_ENV]: endpointId,
    };
    // The branch copies the parent's schema; whatever runs on it runs against this checkout's migrations.
    if ((await spawnInherit("bunx", ["drizzle-kit", "migrate"], { ...process.env, ...env })) !== 0) {
      throw new Error("migrating the test branch failed");
    }
    return { id: branch.id, name: branch.name, endpointId, env, remove };
  } catch (error) {
    await remove();
    throw error;
  }
}
