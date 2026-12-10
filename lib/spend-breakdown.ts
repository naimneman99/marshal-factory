import type { AgentRow, RunRow, SpendSliceRow } from "../db/schema";
import { START_STAGE, STAGES } from "./events";
import { costSplit, type CostSplit, type PricingOverrides, type TokenCounts } from "./pricing";
import { roleOf, type Role } from "./routing";

// Pure, so the run page and scripts/spend-report.ts share it.

export type SliceInput = TokenCounts & Pick<SpendSliceRow, "session_id" | "agent_id" | "stage" | "model" | "effort" | "turns">;
export type AgentInput = Pick<AgentRow, "agent_id" | "subagent_type" | "description" | "effort">;

/** USD per kind of token plus the turns behind it; `known` is false when some tokens have no price (counted as 0). */
export type Spend = CostSplit & { turns: number; known: boolean };

/** One slice with whose it is and what it cost. */
export type PricedSlice = {
  sessionId: string;
  /** "" for the lead. */
  agentId: string;
  /** "lead", or the agent's description, else its type. */
  who: string;
  /** "lead", or the agent's subagent type. */
  role: string;
  /** "lead", the factory role the agent's description names (lib/routing.ts), else "other". */
  factoryRole: FactoryRole;
  stage: string;
  model: string;
  effort: string;
  spend: Spend;
};

export const LEAD = "lead";
export const OTHER = "other";
export type FactoryRole = typeof LEAD | Role | typeof OTHER;

const NONE: Spend = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, turns: 0, known: true };

const add = (a: Spend, b: Spend): Spend => ({
  input: a.input + b.input,
  output: a.output + b.output,
  cacheRead: a.cacheRead + b.cacheRead,
  cacheWrite: a.cacheWrite + b.cacheWrite,
  total: a.total + b.total,
  turns: a.turns + b.turns,
  known: a.known && b.known,
});

export const sumSpend = (items: readonly { spend: Spend }[]) => items.reduce((sum, item) => add(sum, item.spend), NONE);

export function priceSlices(slices: readonly SliceInput[], agents: readonly AgentInput[], overrides?: PricingOverrides): PricedSlice[] {
  const byId = new Map(agents.flatMap((a) => (a.agent_id ? [[a.agent_id, a] as const] : [])));
  return slices.map((s) => {
    const agent = byId.get(s.agent_id);
    const cost = costSplit(s, s.model, overrides);
    const lead = s.agent_id === "";
    return {
      sessionId: s.session_id,
      agentId: s.agent_id,
      who: lead ? LEAD : agent?.description || agent?.subagent_type || `agent ${s.agent_id.slice(0, 8)}`,
      role: lead ? LEAD : agent?.subagent_type || "subagent",
      factoryRole: lead ? LEAD : (roleOf(agent?.description) ?? OTHER),
      stage: s.stage,
      model: s.model,
      effort: s.effort || agent?.effort || "",
      spend: { ...(cost ?? NONE), turns: s.turns, known: cost !== undefined },
    };
  });
}

export type SpendGroup = { key: string; items: PricedSlice[]; spend: Spend };

/** Groups in order of first appearance. */
export function groupSpend(items: readonly PricedSlice[], key: (item: PricedSlice) => string): SpendGroup[] {
  const groups = new Map<string, PricedSlice[]>();
  for (const item of items) {
    const k = key(item);
    groups.set(k, [...(groups.get(k) ?? []), item]);
  }
  return [...groups].map(([k, group]) => ({ key: k, items: group, spend: sumSpend(group) }));
}

const byTotal = (a: SpendGroup, b: SpendGroup) => b.spend.total - a.spend.total;

export type WhoRow = { key: string; who: string; agentId: string; model: string; effort: string; spend: Spend };
export type StageRow = { stage: string; lead: Spend; subagents: Spend; total: Spend };
export type FactoryRoleRow = { role: FactoryRole; spend: Spend };

const STAGE_ORDER: readonly string[] = [START_STAGE, ...STAGES];
const stageRank = (stage: string) => {
  const at = STAGE_ORDER.indexOf(stage);
  return at === -1 ? STAGE_ORDER.length : at;
};

/**
 * One session's spend: a row per who × model × effort (the lead first, then the costliest), a row
 * per factory role (the same order), the lead's and its subagents' cost per stage in stage order,
 * and the total.
 */
export function spendBreakdown(slices: readonly SliceInput[], agents: readonly AgentInput[], overrides?: PricingOverrides) {
  const priced = priceSlices(slices, agents, overrides);
  const rows: WhoRow[] = groupSpend(priced, (s) => `${s.agentId}\0${s.model}\0${s.effort}`)
    .sort((a, b) => Number(b.items[0]!.agentId === "") - Number(a.items[0]!.agentId === "") || byTotal(a, b))
    .map(({ key, items: [first], spend }) => ({ key, who: first!.who, agentId: first!.agentId, model: first!.model, effort: first!.effort, spend }));
  const roles: FactoryRoleRow[] = groupSpend(priced, (s) => s.factoryRole)
    .sort((a, b) => Number(b.key === LEAD) - Number(a.key === LEAD) || byTotal(a, b))
    .map(({ items: [first], spend }) => ({ role: first!.factoryRole, spend }));
  const stages: StageRow[] = groupSpend(priced, (s) => s.stage)
    .sort((a, b) => stageRank(a.key) - stageRank(b.key))
    .map(({ key, items, spend }) => ({
      stage: key,
      total: spend,
      lead: sumSpend(items.filter((s) => s.agentId === "")),
      subagents: sumSpend(items.filter((s) => s.agentId !== "")),
    }));
  return { rows, roles, stages, total: sumSpend(priced) };
}

/** Totals the report prints: per subagent type, factory role, model and effort, costliest first. */
export function spendTotals(priced: readonly PricedSlice[]) {
  const by = (key: (s: PricedSlice) => string) => groupSpend(priced, key).sort(byTotal);
  return {
    byRole: by((s) => s.role),
    byFactoryRole: by((s) => s.factoryRole),
    byModel: by((s) => s.model),
    byEffort: by((s) => s.effort || "unknown"),
    total: sumSpend(priced),
  };
}

/** The stage a run recorded before spend slices is billed to: its totals only say who and which model. */
export const UNSLICED = "unsliced";

type RunTokens = TokenCounts & Pick<RunRow, "session_id" | "model">;
type AgentTokens = TokenCounts & AgentInput & Pick<AgentRow, "session_id" | "model">;

/** A run without slices as slices of its runs and agents rows, one per transcript, so it prices the same way. */
export function unslicedRun(run: RunTokens, agents: readonly AgentTokens[]): SliceInput[] {
  const slice = (agentId: string, row: TokenCounts & { model: string | null }, effort: string): SliceInput => ({
    session_id: run.session_id,
    agent_id: agentId,
    stage: UNSLICED,
    model: row.model ?? "unknown",
    effort,
    turns: 0,
    input_tokens: row.input_tokens,
    output_tokens: row.output_tokens,
    cache_read_tokens: row.cache_read_tokens,
    cache_write_tokens: row.cache_write_tokens,
    cache_write_1h_tokens: row.cache_write_1h_tokens,
  });
  // An agent with no id never launched, so it has no tokens either.
  return [slice("", run, ""), ...agents.flatMap((a) => (a.agent_id ? [slice(a.agent_id, a, a.effort ?? "")] : []))];
}

/**
 * Every run's slices to price: its spend_slices rows, or, for a run recorded before slices existed,
 * its runs/agents totals (unslicedRun). Returns the runs priced that way too, so a report can mark them.
 */
export function runSlices<R extends RunTokens>(runs: readonly R[], agents: readonly AgentTokens[], slices: readonly SliceInput[]) {
  const sliced = new Set(slices.map((s) => s.session_id));
  const unsliced = runs.filter((r) => !sliced.has(r.session_id));
  return {
    slices: [...slices, ...unsliced.flatMap((r) => unslicedRun(r, agents.filter((a) => a.session_id === r.session_id)))],
    unsliced,
  };
}
