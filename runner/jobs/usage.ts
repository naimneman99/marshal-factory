import { and, eq, gt, inArray, isNotNull } from "drizzle-orm";
import { db } from "../../db/client";
import { agents, jobs, runs, type RunRow } from "../../db/schema";
import type { Usage } from "../../lib/events";
import { isMcpSession } from "../../lib/factory";
import { HostGoneError, hosts, isHibernated, type JobHost } from "../../lib/host";
import { subagentTranscripts, sumUsage, transcriptPathFor } from "../../lib/transcript";
import { recordCodexUsage } from "../codex-usage";
import { postEvent } from "../ingest-client";

/**
 * Rebuilds usage from transcripts for factory runs whose numbers fell behind, such as a run
 * interrupted before its Stop hook. It goes through the same greatest() projection as every
 * usage event, keyed on the totals, so replays and live updates cannot double count. A Codex run
 * (`mcp:` session) is read from its rollouts instead, every pass, since nothing else reports it. A
 * run whose sandbox is gone has no transcripts left to read; it is skipped and the rest go on.
 */
export async function reconcileUsage({ only }: { only?: string[] } = {}) {
  const recent = await db
    .select({ run: runs, sandbox_id: jobs.sandbox_id, sandbox_snapshot: jobs.sandbox_snapshot, stage: jobs.stage })
    .from(runs)
    .leftJoin(jobs, eq(jobs.key, runs.job_key))
    .where(
      and(
        isNotNull(runs.job_key),
        gt(runs.last_event_at, new Date(Date.now() - 7 * 86_400_000)),
        only ? inArray(runs.job_key, only) : undefined,
      ),
    );
  const fixed: string[] = [];
  for (const { run, sandbox_id, sandbox_snapshot, stage } of recent) {
    // A hibernated job's transcripts are in its snapshot; its thread is settled, so nothing is behind.
    if (isHibernated({ key: run.job_key!, sandbox_id, sandbox_snapshot })) continue;
    try {
      const host = hosts.forJob({ key: run.job_key!, sandbox_id });
      // A merged or failed job's thread is done, so its subagents are settled.
      const final = stage === "merged" || stage === "failed";
      if (await (isMcpSession(run.session_id) ? recordCodexUsage(run, host, { final }) : reconcileRun(run, host))) fixed.push(run.job_key!);
    } catch (error) {
      if (!(error instanceof HostGoneError)) throw error;
      console.log(JSON.stringify({ at: new Date().toISOString(), event: "reconcile:skipped", key: run.job_key, session: run.session_id, reason: error.message }));
    }
  }
  return fixed;
}

/** Posts the run's usage when its transcripts are ahead of the board; true when it did. */
async function reconcileRun(run: RunRow, host: JobHost) {
  const path = transcriptPathFor(run);
  const transcript = path ? await host.readFile(path) : null;
  if (!path || transcript === null) return false;
  const usage = sumUsage(transcript);
  if (usage.model === "unknown") return false;
  const subagents = await subagentTranscripts(path, run.session_id, host);
  const rows = await db.select().from(agents).where(eq(agents.session_id, run.session_id));
  const lags = (u: Usage, row: { input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_write_tokens: number } | undefined) =>
    !row ||
    u.input > row.input_tokens ||
    u.output > row.output_tokens ||
    u.cacheRead > row.cache_read_tokens ||
    u.cacheWrite > row.cache_write_tokens;
  const behind = lags(usage, run) || subagents.some((s) => lags(s.usage, rows.find((r) => r.agent_id === s.agentId)));
  if (!behind) return false;
  const fingerprint = [usage, ...subagents.map((s) => s.usage)]
    .map((u) => `${u.input}.${u.output}.${u.cacheRead}.${u.cacheWrite}`)
    .join(":");
  await postEvent({
    eventId: `reconcile:${run.session_id}:${fingerprint}`,
    sessionId: run.session_id,
    // The transcript's own last write, so the watchdog never mistakes a reconcile for activity.
    at: Math.min(Math.floor(await host.mtimeMs(path)), run.last_event_at.getTime()),
    kind: "usage",
    usage,
    agents: subagents,
    transcriptPath: path,
  });
  return true;
}
