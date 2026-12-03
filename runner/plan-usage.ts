import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { UNKNOWN, type Known } from "../lib/machine";
import { parseUsageResponse, type PlanUsage } from "../lib/plan-usage";

// Reads the Claude plan's usage the way Claude Code's /usage does: the same endpoint, with the access
// token Claude Code keeps for this machine's login. The endpoint is not a published API, so any
// failure reports unknown instead of guessing. The token is only read, never refreshed: refreshing
// would rotate it under Claude Code. An expired token waits for Claude Code's next refresh.

const run = promisify(execFile);
const USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
/** Claude Code polls about this often; every beat would ask far more than the window moves. */
export const PLAN_USAGE_EVERY_MS = 5 * 60_000;

const credentialsSchema = z.object({
  claudeAiOauth: z.object({ accessToken: z.string().min(1), expiresAt: z.number() }),
});

/** macOS keeps Claude Code's login in the keychain; elsewhere it is a file in its config directory. */
async function readCredentials(platform: NodeJS.Platform): Promise<string> {
  if (platform === "darwin") {
    const { stdout } = await run("security", ["find-generic-password", "-s", "Claude Code-credentials", "-w"], { timeout: 5_000 });
    return stdout;
  }
  return readFile(join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), ".credentials.json"), "utf8");
}

/** The login's access token while it has a minute left; throws when there is no Claude login or it expired. */
export async function accessToken({ platform = process.platform, now = Date.now(), read = readCredentials } = {}) {
  const { accessToken: token, expiresAt } = credentialsSchema.parse(JSON.parse(await read(platform))).claudeAiOauth;
  if (expiresAt - now < 60_000) throw new Error("the Claude login's access token expired; Claude Code refreshes it on its next run");
  return token;
}

export async function fetchPlanUsage(token: string, now: Date, fetcher: typeof fetch = fetch): Promise<PlanUsage> {
  const res = await fetcher(USAGE_URL, {
    headers: { Authorization: `Bearer ${token}`, "anthropic-beta": "oauth-2025-04-20", "User-Agent": "factory-runner" },
    signal: AbortSignal.timeout(5_000),
  });
  if (!res.ok) throw new Error(`the usage endpoint answered ${res.status}`);
  return parseUsageResponse(await res.json(), now);
}

/**
 * A heartbeat collector that reads the usage at most every `everyMs` and hands back the last reading
 * in between, a failure included, so a broken login is not retried on every beat.
 */
export function planUsageCollector({
  read = async (now: Date) => fetchPlanUsage(await accessToken({ now: now.getTime() }), now),
  everyMs = PLAN_USAGE_EVERY_MS,
  now = Date.now,
}: { read?: (now: Date) => Promise<PlanUsage>; everyMs?: number; now?: () => number } = {}) {
  let last: { at: number; value: Known<PlanUsage> } | undefined;
  return async (): Promise<Known<PlanUsage>> => {
    const at = now();
    if (last && at - last.at < everyMs) return last.value;
    const value = await read(new Date(at)).catch((): typeof UNKNOWN => UNKNOWN);
    last = { at, value };
    return value;
  };
}
