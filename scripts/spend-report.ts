/**
 * Where factory spend went, from the database: per job, then by subagent type, factory role
 * (the role an Agent description names, lib/routing.ts), model and effort.
 *
 *   bun scripts/spend-report.ts --since 2026-12-01 [--repo <name>]
 *
 * Prices at lib/pricing.ts's defaults, as the panel does. A run recorded before spend slices
 * existed counts at its runs/agents totals and its job is marked with *.
 */
import { parseArgs } from "node:util";
import { and, eq, gte, inArray, isNotNull } from "drizzle-orm";

const { values } = parseArgs({ options: { since: { type: "string" }, repo: { type: "string" } } });
const since = new Date(values.since ?? "");
if (Number.isNaN(since.getTime())) {
  console.error("usage: bun scripts/spend-report.ts --since <iso date> [--repo <name>]");
  process.exit(2);
}

process.loadEnvFile(".env.local");
const { db } = await import("../db/client");
const { agents, runs, spendSlices } = await import("../db/schema");
const { groupSpend, LEAD, priceSlices, spendTotals, sumSpend, unslicedRun } = await import("../lib/spend-breakdown");
type Spend = import("../lib/spend-breakdown").Spend;
type SpendGroup = import("../lib/spend-breakdown").SpendGroup;

try {
  const jobRuns = await db
    .select()
    .from(runs)
    .where(and(isNotNull(runs.job_key), gte(runs.started_at, since), values.repo ? eq(runs.repo, values.repo) : undefined))
    .orderBy(runs.started_at);
  const sessions = jobRuns.map((r) => r.session_id);
  const [agentRows, sliceRows] = sessions.length
    ? await Promise.all([
        db.select().from(agents).where(inArray(agents.session_id, sessions)),
        db.select().from(spendSlices).where(inArray(spendSlices.session_id, sessions)),
      ])
    : [[], []];

  const sliced = new Set(sliceRows.map((s) => s.session_id));
  const unsliced = jobRuns.filter((r) => !sliced.has(r.session_id));
  const slices = [...sliceRows, ...unsliced.flatMap((r) => unslicedRun(r, agentRows.filter((a) => a.session_id === r.session_id)))];
  const priced = priceSlices(slices, agentRows);

  const jobOf = new Map(jobRuns.map((r) => [r.session_id, r.job_key!]));
  const unslicedJobs = new Set(unsliced.map((r) => r.job_key!));
  const usd = (spend: Spend) => `$${spend.total.toFixed(2)}${spend.known ? "" : "?"}`;
  const money = (n: number) => `$${n.toFixed(2)}`;

  const perJob = groupSpend(priced, (s) => jobOf.get(s.sessionId)!).map(({ key, items, spend }) => ({
    job: unslicedJobs.has(key) ? `${key} *` : key,
    lead: usd(sumSpend(items.filter((s) => s.agentId === ""))),
    subagents: usd(sumSpend(items.filter((s) => s.agentId !== ""))),
    output: money(spend.output),
    "cache read": money(spend.cacheRead),
    "cache write": money(spend.cacheWrite),
    total: usd(spend),
  }));
  const table = (title: string, groups: SpendGroup[]) => {
    console.log(`\n${title}`);
    console.table(
      groups.map(({ key, spend }) => ({ [title]: key, turns: spend.turns, output: money(spend.output), "cache read": money(spend.cacheRead), "cache write": money(spend.cacheWrite), total: usd(spend) })),
    );
  };

  console.log(`Spend of ${jobRuns.length} runs (${new Set(jobOf.values()).size} jobs) started since ${since.toISOString()}${values.repo ? ` in ${values.repo}` : ""}`);
  console.table(perJob);
  const totals = spendTotals(priced);
  table("role", totals.byRole);
  table("factory role", totals.byFactoryRole);
  table("model", totals.byModel);
  table("effort", totals.byEffort);
  console.log(`\nTotal ${usd(totals.total)} (${LEAD} ${money(totals.byRole.find((g) => g.key === LEAD)?.spend.total ?? 0)})`);
  if (unslicedJobs.size > 0) console.log("* has runs without spend slices, counted at their totals: no stage, and effort only where the agent row has it");
  if (!totals.total.known) console.log("? some tokens are on a model without a price and count as $0");
} finally {
  await db.$client.end();
}
