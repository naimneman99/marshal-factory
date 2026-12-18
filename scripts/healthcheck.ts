/**
 * A version's health as one JSON object, so two versions compare with `diff` or `jq`.
 *
 *   bun scripts/healthcheck.ts [--until <iso date>] [--suites]
 *
 * The automated part of docs/archive/v0.1.0-baseline.md Appendix A, with the same definitions.
 * `--until` bounds every time-based number: jobs claimed, events, evidence and runs started at or
 * before it, and the 48 h runner log window ends there (default now). Workflow counts are GitHub's
 * today. Spend is priced at lib/pricing.ts's defaults, as the panel does. It only reads: the
 * database work runs in a read-only transaction, and GitHub is only asked with GET.
 */
import { execFile } from "node:child_process";
import { parseArgs } from "node:util";
import { and, inArray, isNotNull, lte, sql } from "drizzle-orm";

const { values } = parseArgs({ options: { until: { type: "string" }, suites: { type: "boolean", default: false } } });
const until = values.until === undefined ? new Date() : new Date(values.until);
if (Number.isNaN(until.getTime())) {
  console.error("usage: bun scripts/healthcheck.ts [--until <iso date>] [--suites]");
  process.exit(2);
}

process.loadEnvFile(".env.local");
const { db } = await import("../db/client");
const { agents, runs, spendSlices } = await import("../db/schema");
const { priceSlices, runSlices, spendTotals } = await import("../lib/spend-breakdown");
const { parseAssessment } = await import("../lib/assessment");
type SpendGroup = import("../lib/spend-breakdown").SpendGroup;

const HOUR_MS = 3_600_000;
const ERROR_EVENT = /error|Rejection/;

/** Exit code and stdout; a command that can't start or times out has exit code null. */
function run(command: string, args: string[], timeoutMs = 10 * 60_000) {
  return new Promise<{ code: number | null; stdout: string }>((resolve) => {
    execFile(command, args, { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 }, (error, stdout) =>
      resolve({ code: error ? (typeof error.code === "number" ? error.code : null) : 0, stdout }),
    );
  });
}

// Code point order, not the locale's, so the output is the same on every machine.
const byKey = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const sorted = <T>(entries: Iterable<[string, T]>) => Object.fromEntries([...entries].sort(([a], [b]) => byKey(a, b)));
const countBy = (keys: readonly string[]) => {
  const counts = new Map<string, number>();
  for (const k of keys) counts.set(k, (counts.get(k) ?? 0) + 1);
  return sorted(counts);
};
const cents = (n: number) => Math.round(n * 100) / 100;
const share = (part: number, whole: number) => (whole === 0 ? null : Math.round((part / whole) * 1000) / 1000);
const minutes = (n: number | null) => (n === null ? null : Math.round(n));
const usdBy = (groups: SpendGroup[]) => sorted(groups.map(({ key, spend }) => [key, cents(spend.total)]));

async function version() {
  const [tag, commit, behind] = await Promise.all([
    run("git", ["describe", "--tags", "--abbrev=0"]),
    run("git", ["rev-parse", "HEAD"]),
    run("git", ["rev-list", "--count", "HEAD..origin/main"]),
  ]);
  return {
    tag: tag.code === 0 ? tag.stdout.trim() : null,
    commit: commit.stdout.trim(),
    /** Commits on origin/main, as last fetched, that HEAD lacks: how far the checkout is from what merged. */
    behind: behind.code === 0 ? Number(behind.stdout.trim()) : null,
  };
}

async function code() {
  const [tsc, lint, suites] = await Promise.all([
    // Next's route types live in .next, which only a build or typegen writes; without them tsc fails on any checkout.
    run("bunx", ["next", "typegen"]).then(() => run("bunx", ["tsc", "--noEmit", "-p", "."])),
    run("bun", ["run", "lint"]),
    values.suites ? run("bun", ["run", "test:regressions"], 60 * 60_000) : undefined,
  ]);
  return { tsc: tsc.code, lint: lint.code, ...(suites && { suites: suites.code }) };
}

/** Nearest-rank p50 and p90, in whole ms; null for no samples. */
const percentiles = (values: readonly number[]) => {
  if (values.length === 0) return null;
  const ordered = [...values].sort((a, b) => a - b);
  const at = (p: number) => Math.round(ordered[Math.max(0, Math.ceil(p * ordered.length) - 1)]!);
  return { n: ordered.length, p50: at(0.5), p90: at(0.9) };
};
const percentilesBy = (samples: Map<string, number[]>) => sorted([...samples].map(([key, values]) => [key, percentiles(values)]));
const push = (samples: Map<string, number[]>, key: string, value: unknown) => {
  if (typeof value !== "number") return;
  const values = samples.get(key);
  if (values) values.push(value);
  else samples.set(key, [value]);
};

/**
 * From the runner's journald log: events whose name says error, and where the time goes (tick ms,
 * each tick step's ms, and each queue item's wait, keyed by its event name without `:error`). Null
 * when the journal can't be read.
 */
async function runnerLog() {
  const since = Math.floor((until.getTime() - 48 * HOUR_MS) / 1000);
  const { code, stdout } = await run("journalctl", ["--user", "-u", "marshal-factory-runner", "--since", `@${since}`, "--until", `@${Math.floor(until.getTime() / 1000)}`, "-o", "cat"]);
  if (code !== 0) return null;
  const errors: string[] = [];
  const tickMs: number[] = [];
  const stepsMs = new Map<string, number[]>();
  const waitMs = new Map<string, number[]>();
  for (const line of stdout.split("\n")) {
    if (!line.startsWith("{")) continue;
    let parsed: { event?: unknown; ms?: unknown; waitMs?: unknown; stepsMs?: unknown };
    try {
      parsed = JSON.parse(line) as typeof parsed;
    } catch {
      continue;
    }
    const { event } = parsed;
    if (typeof event !== "string") continue;
    if (ERROR_EVENT.test(event)) errors.push(event);
    push(waitMs, event.replace(/:error$/, ""), parsed.waitMs);
    if (event !== "tick") continue;
    if (typeof parsed.ms === "number") tickMs.push(parsed.ms);
    if (parsed.stepsMs && typeof parsed.stepsMs === "object") {
      for (const [step, ms] of Object.entries(parsed.stepsMs)) push(stepsMs, step, ms);
    }
  }
  return { errors: countBy(errors), tickMs: percentiles(tickMs), stepsMs: percentilesBy(stepsMs), waitMs: percentilesBy(waitMs) };
}

/** Actions workflows in the repo, by GET; null when gh can't answer. */
async function workflows(repo: string) {
  const { code, stdout } = await run("gh", ["api", `repos/${repo}/actions/workflows`, "--jq", ".total_count"], 30_000);
  return code === 0 ? Number(stdout.trim()) : null;
}

const checks = Promise.all([version(), code(), runnerLog()]);

const facts = await db.transaction(
  async (tx) => {
    const rows = async <T>(query: ReturnType<typeof sql>) => (await tx.execute(query)).rows as T[];

    const jobs = await rows<{ key: string; repo: string; stage: string; merged_at: string | null; approved: boolean }>(sql`
      with stage as (
        select distinct on (job_key) job_key, payload->>'stage' as stage
        from events where kind = 'stage' and refusal is null and job_key is not null and at <= ${until}
        order by job_key, at desc)
      select j.key, j.repo, coalesce(s.stage, 'queued') as stage,
        j.merge_decision->'merged'->>'at' as merged_at, j.merge_decision ? 'approvedBy' as approved
      from jobs j left join stage s on s.job_key = j.key
      where j.claimed_at <= ${until}
      order by j.key`);

    // Appendix A's query: a job's first event of any kind to its first pr stage event.
    const [toPr] = await rows<{ p: [number, number] | null }>(sql`
      with pr as (select job_key, min(at) t from events where kind = 'stage' and payload->>'stage' = 'pr' and at <= ${until} group by 1),
        st as (select job_key, min(at) t from events where job_key is not null and at <= ${until} group by 1)
      select percentile_cont(array[0.5, 0.9]) within group (order by extract(epoch from pr.t - st.t) / 60) as p
      from st join pr using (job_key)`);

    const [prToMerge] = await rows<{ p: number | null }>(sql`
      with pr as (select job_key, min(at) t from events where kind = 'stage' and payload->>'stage' = 'pr' group by 1)
      select percentile_cont(0.5) within group (order by extract(epoch from (j.merge_decision->'merged'->>'at')::timestamptz - pr.t) / 60) as p
      from jobs j join pr on pr.job_key = j.key
      where (j.merge_decision->'merged'->>'at')::timestamptz <= ${until}`);

    const assessments = await rows<{ job_key: string; assessment: unknown }>(sql`
      select distinct on (job_key) job_key, payload->'assessment' as assessment
      from events where kind = 'stage' and payload->>'stage' = 'pr' and refusal is null and job_key is not null and at <= ${until}
      order by job_key, at desc`);

    const evidence = await rows<{ producer: string; source: string }>(sql`
      select distinct on (job_key) producer, source
      from job_evidence where recorded_at <= ${until}
      order by job_key, recorded_at desc`);

    const jobRuns = await tx
      .select()
      .from(runs)
      .where(and(isNotNull(runs.job_key), lte(runs.started_at, until)));
    const sessions = jobRuns.map((r) => r.session_id);
    const [agentRows, sliceRows] = sessions.length
      ? await Promise.all([
          tx.select().from(agents).where(inArray(agents.session_id, sessions)),
          tx.select().from(spendSlices).where(inArray(spendSlices.session_id, sessions)),
        ])
      : [[], []];

    return { jobs, toPr: toPr?.p ?? null, prToMerge: prToMerge?.p ?? null, assessments, evidence, jobRuns, agentRows, sliceRows };
  },
  { accessMode: "read only" },
);
await db.$client.end();

const { jobs } = facts;
const factory = jobs.filter((j) => j.merged_at !== null && new Date(j.merged_at) <= until);
const merged = jobs.filter((j) => j.stage === "merged").length;

const parsed = facts.assessments.flatMap(({ job_key, assessment }) => {
  const a = parseAssessment(assessment);
  return a ? [{ job: job_key, ...a.confidence }] : [];
});
const notConfident = parsed.filter((a) => !a.confident).sort((a, b) => byKey(a.job, b.job));

const { slices } = runSlices(facts.jobRuns, facts.agentRows, facts.sliceRows);
const totals = spendTotals(priceSlices(slices, facts.agentRows));
const costJobs = new Set(facts.jobRuns.map((r) => r.job_key)).size;

const repos = [...new Set(jobs.map((j) => j.repo))].sort(byKey);
const [[versionInfo, codeInfo, runnerInfo], workflowCounts] = await Promise.all([checks, Promise.all(repos.map(workflows))]);

const health = {
  version: versionInfo,
  delivery: {
    jobs: jobs.length,
    byRepo: countBy(jobs.map((j) => j.repo)),
    byStage: countBy(jobs.map((j) => j.stage)),
    merged,
    mergedByFactory: { total: factory.length, autonomous: factory.filter((j) => !j.approved).length, approved: factory.filter((j) => j.approved).length },
    mergedOutsideFactory: merged - factory.length,
    minutesToPr: { median: minutes(facts.toPr?.[0] ?? null), p90: minutes(facts.toPr?.[1] ?? null) },
    minutesPrToMerge: { median: minutes(facts.prToMerge) },
  },
  honesty: {
    assessed: parsed.length,
    confident: parsed.length - notConfident.length,
    confidentShare: share(parsed.length - notConfident.length, parsed.length),
    notConfident: notConfident.map(({ job, reason }) => ({ job, reason: reason ?? null })),
  },
  evidence: {
    records: facts.evidence.length,
    byProducer: countBy(facts.evidence.map((e) => e.producer)),
    bySource: countBy(facts.evidence.map((e) => e.source)),
  },
  cost: {
    totalUsd: cents(totals.total.total),
    pricedAllTokens: totals.total.known,
    runs: facts.jobRuns.length,
    jobs: costJobs,
    perJobUsd: costJobs === 0 ? null : cents(totals.total.total / costJobs),
    byKindUsd: { input: cents(totals.total.input), output: cents(totals.total.output), cacheRead: cents(totals.total.cacheRead), cacheWrite: cents(totals.total.cacheWrite) },
    byRoleUsd: usdBy(totals.byRole),
    byFactoryRoleUsd: usdBy(totals.byFactoryRole),
    byModelUsd: usdBy(totals.byModel),
    byEffortUsd: usdBy(totals.byEffort),
  },
  ops: {
    window: { from: new Date(until.getTime() - 48 * HOUR_MS).toISOString(), to: until.toISOString() },
    runnerErrors: runnerInfo?.errors ?? null,
    /** p50 and p90 over the window: whole ticks, each tick step that ran, and each queue item's wait from enqueue to start. */
    tickMs: runnerInfo?.tickMs ?? null,
    tickStepsMs: runnerInfo?.stepsMs ?? null,
    queueWaitMs: runnerInfo?.waitMs ?? null,
    workflows: sorted(repos.map((repo, i) => [repo, workflowCounts[i]!])),
  },
  code: codeInfo,
};

console.log(JSON.stringify(health, null, 2));
