import { and, eq, gt, inArray, isNotNull, isNull, notInArray, or } from "drizzle-orm";
import { db } from "../../db/client";
import { agents, jobs, runs, spendSlices, type RunRow } from "../../db/schema";
import type { Stage, Usage } from "../../lib/events";
import { isMcpSession } from "../../lib/factory";
import { HostGoneError, hosts, isHibernated, type JobHost } from "../../lib/host";
import { readUsage, subagentTranscripts, transcriptPathFor } from "../../lib/transcript";
import { recordCodexUsage } from "../codex-usage";
import { postEvent } from "../ingest-client";

const SETTLED: Stage[] = ["merged", "failed"];
/** Each settled run's last_event_at when this process last reconciled it; a restart reads them all once more. */
const reconciledAt = new Map<string, number>();
/**
 * Runs this process last read while their job was live. The live pass still owes each its final
 * read once the job settles; a restart owes none, since the settled pass reads every run once then.
 */
const owedFinal = new Set<string>();

/**
 * Rebuilds usage from transcripts for factory runs whose numbers fell behind, such as a run
 * interrupted before its Stop hook, or one recorded before spend slices existed (which backfills
 * them). It goes through the same greatest() projection as every
 * usage event, keyed on the totals, so replays and live updates cannot double count. A Codex run
 * (`mcp:` session) is read from its rollouts instead, every pass while its job is live, since nothing
 * else reports it. A merged or failed job's usage is final once read, so its run is read again only
 * after an event newer than its last reconcile in this process. `settled` limits the pass to those
 * jobs (true) or to the live ones (false); the live pass also takes the final read of a run it read
 * while live, so a job that just settled waits one tick for it, not the settled pass's 10 minutes.
 * A run whose sandbox is gone has no transcripts left to read; it is skipped and the rest go on.
 */
export async function reconcileUsage({ only, settled }: { only?: string[]; settled?: boolean } = {}) {
  const recent = await db
    .select({ run: runs, sandbox_id: jobs.sandbox_id, sandbox_snapshot: jobs.sandbox_snapshot, stage: jobs.stage })
    .from(runs)
    .leftJoin(jobs, eq(jobs.key, runs.job_key))
    .where(
      and(
        isNotNull(runs.job_key),
        gt(runs.last_event_at, new Date(Date.now() - 7 * 86_400_000)),
        only ? inArray(runs.job_key, only) : undefined,
        settled === undefined
          ? undefined
          : settled
            ? inArray(jobs.stage, SETTLED)
            : or(isNull(jobs.stage), notInArray(jobs.stage, SETTLED), owedFinal.size > 0 ? inArray(runs.session_id, [...owedFinal]) : undefined),
      ),
    );
  const fixed: string[] = [];
  for (const { run, sandbox_id, sandbox_snapshot, stage } of recent) {
    // A merged or failed job's thread is done, so its subagents are settled.
    const final = stage !== null && SETTLED.includes(stage);
    if (final) owedFinal.delete(run.session_id);
    else owedFinal.add(run.session_id);
    // A hibernated job's transcripts are in its snapshot; its thread is settled, so nothing is behind.
    if (isHibernated({ key: run.job_key!, sandbox_id, sandbox_snapshot })) continue;
    if (final && run.last_event_at.getTime() <= (reconciledAt.get(run.session_id) ?? -Infinity)) continue;
    try {
      const host = hosts.forJob({ key: run.job_key!, sandbox_id });
      if (await (isMcpSession(run.session_id) ? recordCodexUsage(run, host, { final }) : reconcileRun(run, host))) fixed.push(run.job_key!);
    } catch (error) {
      if (!(error instanceof HostGoneError)) throw error;
      console.log(JSON.stringify({ at: new Date().toISOString(), event: "reconcile:skipped", key: run.job_key, session: run.session_id, reason: error.message }));
    }
    if (final) reconciledAt.set(run.session_id, run.last_event_at.getTime());
  }
  return fixed;
}

type Recorded = Pick<RunRow, "input_tokens" | "output_tokens" | "cache_read_tokens" | "cache_write_tokens" | "cache_write_1h_tokens">;

const lags = (u: Usage, row: Recorded | undefined) =>
  !row ||
  u.input > row.input_tokens ||
  u.output > row.output_tokens ||
  u.cacheRead > row.cache_read_tokens ||
  u.cacheWrite > row.cache_write_tokens ||
  u.cacheWrite1h > row.cache_write_1h_tokens;

/** Posts the run's usage when its transcripts are ahead of the board, or it has no spend slices yet; true when it did. */
async function reconcileRun(run: RunRow, host: JobHost) {
  const path = transcriptPathFor(run);
  const transcript = path ? await host.readFile(path) : null;
  if (!path || transcript === null) return false;
  const { usage, slices, timeline } = readUsage(transcript);
  if (usage.model === "unknown") return false;
  const subagents = await subagentTranscripts(path, run.session_id, host, timeline);
  const rows = await db.select().from(agents).where(eq(agents.session_id, run.session_id));
  const [sliced] = await db.select({ session_id: spendSlices.session_id }).from(spendSlices).where(eq(spendSlices.session_id, run.session_id)).limit(1);
  const behind = !sliced || lags(usage, run) || subagents.some((s) => lags(s.usage, rows.find((r) => r.agent_id === s.agentId)));
  if (!behind) return false;
  const fingerprint = [usage, ...subagents.map((s) => s.usage)]
    .map((u) => `${u.input}.${u.output}.${u.cacheRead}.${u.cacheWrite}.${u.cacheWrite1h}`)
    .join(":");
  await postEvent({
    eventId: `reconcile:${run.session_id}:${fingerprint}`,
    sessionId: run.session_id,
    // The transcript's own last write, so the watchdog never mistakes a reconcile for activity.
    at: Math.min(Math.floor(await host.mtimeMs(path)), run.last_event_at.getTime()),
    kind: "usage",
    usage,
    slices,
    agents: subagents,
    transcriptPath: path,
  });
  return true;
}
