import "./test-guard";
import assert from "node:assert/strict";
import { costSplit, knownCostUsd } from "../lib/pricing";
import { LEAD, OTHER, priceSlices, runSlices, spendBreakdown, spendTotals, sumSpend, UNSLICED, unslicedRun, type SliceInput } from "../lib/spend-breakdown";

const M = 1_000_000;
const tokens = (t: { input?: number; output?: number; read?: number; write?: number; hour?: number }) => ({
  input_tokens: t.input ?? 0,
  output_tokens: t.output ?? 0,
  cache_read_tokens: t.read ?? 0,
  cache_write_tokens: t.write ?? 0,
  cache_write_1h_tokens: t.hour ?? 0,
});

// --- pricing: Opus is $4 input, $5 a 5-minute write, so $8 a 1-hour write.
assert.equal(knownCostUsd(tokens({ write: M }), "claude-opus-5-5"), 5, "a write with no 1-hour part is priced at the 5-minute rate");
assert.equal(knownCostUsd(tokens({ write: M, hour: M }), "claude-opus-5-5"), 8, "a 1-hour write costs 2x input");
assert.equal(knownCostUsd(tokens({ write: M, hour: 0.5 * M }), "claude-opus-5-5"), 2.5 + 4, "a mixed write prices each part at its rate");
assert.equal(
  knownCostUsd(tokens({ write: M, hour: M }), "claude-opus-5-5", { "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5, cacheWrite1h: 6 } }),
  6,
  "an override can price the 1-hour write itself",
);
assert.deepEqual(
  costSplit(tokens({ input: M, output: M, read: M, write: M, hour: M }), "claude-opus-5-5"),
  { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 8, total: 32.2 },
  "the split names each kind of token's cost",
);
assert.equal(costSplit(tokens({ input: 1 }), "gpt-9-nova"), undefined, "an unpriced model has no split");

// --- the breakdown of one session
const S = "session-1";
const slice = (agentId: string, stage: string, model: string, effort: string, turns: number, t: Parameters<typeof tokens>[0]): SliceInput => ({
  session_id: S,
  agent_id: agentId,
  stage,
  model,
  effort,
  turns,
  ...tokens(t),
});
const slices = [
  slice("", "triage", "claude-opus-5-5", "medium", 3, { output: M }),
  slice("", "start", "claude-opus-5-5", "medium", 2, { read: M, write: M, hour: M }),
  slice("a1", "implementing", "claude-sonnet-5-5", "", 10, { output: M, read: M }),
  slice("a1", "triage", "claude-sonnet-5-5", "", 1, { input: M }),
  slice("a2", "implementing", "claude-haiku-5-5", "low", 4, { output: M }),
  slice("a3", "implementing", "gpt-9-nova", "high", 1, { output: M }),
];
const agents = [
  { agent_id: "a1", subagent_type: "pstack:poteto-agent", description: "Implement it", effort: "high" },
  { agent_id: "a2", subagent_type: "Explore", description: null, effort: null },
];
const { rows, stages, total } = spendBreakdown(slices, agents);
assert.deepEqual(
  rows.map((r) => [r.who, r.model, r.effort, r.spend.turns, r.spend.output, r.spend.cacheRead, r.spend.cacheWrite, r.spend.total, r.spend.known]),
  [
    [LEAD, "claude-opus-5-5", "medium", 5, 20, 0.2, 8, 28.2, true],
    ["Implement it", "claude-sonnet-5-5", "high", 11, 10, 0.2, 0, 12.2, true],
    ["Explore", "claude-haiku-5-5", "low", 4, 0.5, 0, 0, 0.5, true],
    ["agent a3", "gpt-9-nova", "high", 1, 0, 0, 0, 0, false],
  ],
  "a row per who, model and effort, the lead first, then the costliest; effort falls back to the agent's; an unpriced row is marked",
);
assert.deepEqual(
  stages.map((s) => [s.stage, s.lead.total, s.subagents.total]),
  [
    ["start", 8.2, 0],
    ["triage", 20, 2],
    ["implementing", 0, 10.2 + 0.5],
  ],
  "the lead's and the subagents' cost per stage, in stage order",
);
assert.equal(Math.round(total.total * 100) / 100, 40.9, "the total sums every slice");
assert.equal(total.known, false, "and is not fully known with an unpriced model in it");

const totals = spendTotals(priceSlices(slices, agents));
assert.deepEqual(
  totals.byRole.map((g) => g.key),
  [LEAD, "pstack:poteto-agent", "Explore", "subagent"],
  "totals by role: the lead, then each subagent type, costliest first",
);
assert.deepEqual(totals.byEffort.map((g) => g.key), ["medium", "high", "low"], "totals by effort");

// --- spend by factory role, from the role an Agent description starts with (lib/routing.ts)
const routed = [
  slice("", "triage", "claude-opus-5-5", "medium", 1, { output: M }),
  slice("i1", "implementing", "claude-opus-5-5", "high", 1, { output: 2 * M }),
  slice("i2", "implementing", "claude-opus-5-5", "high", 1, { output: 2 * M }),
  slice("r1", "verifying", "claude-opus-5-5", "medium", 1, { output: 0.75 * M }),
  slice("h1", "verifying", "claude-sonnet-5-5", "medium", 1, { output: M }),
  slice("o1", "verifying", "claude-haiku-5-5", "low", 1, { output: M }),
  slice("o2", "verifying", "claude-haiku-5-5", "low", 1, { output: M }),
];
const routedAgents = [
  { agent_id: "i1", subagent_type: "pstack:poteto-agent", description: "implementer: add role routing", effort: "high" },
  { agent_id: "i2", subagent_type: "pstack:poteto-agent", description: "  Implementer : fix the form", effort: "high" },
  { agent_id: "r1", subagent_type: "pstack:poteto-agent", description: "REVIEWER: judge the diff", effort: "medium" },
  { agent_id: "h1", subagent_type: "Explore", description: "helper: rerun the checks", effort: "medium" },
  { agent_id: "o1", subagent_type: "Explore", description: "implement the reviewer: part", effort: "low" },
];
assert.deepEqual(
  priceSlices(routed, routedAgents).map((s) => [s.agentId, s.factoryRole]),
  [["", LEAD], ["i1", "implementer"], ["i2", "implementer"], ["r1", "reviewer"], ["h1", "helper"], ["o1", OTHER], ["o2", OTHER]],
  "the lead is the lead; a description's leading role names its role in any case; one with the role elsewhere, or no agent row, is other",
);
assert.deepEqual(
  spendBreakdown(routed, routedAgents).roles.map((r) => [r.role, r.spend.turns, r.spend.total]),
  [[LEAD, 1, 20], ["implementer", 2, 80], ["reviewer", 1, 15], ["helper", 1, 10], [OTHER, 2, 1]],
  "a row per factory role, the lead first, then the costliest",
);
assert.deepEqual(
  spendTotals(priceSlices(routed, routedAgents)).byFactoryRole.map((g) => [g.key, g.spend.total]),
  [["implementer", 80], [LEAD, 20], ["reviewer", 15], ["helper", 10], [OTHER, 1]],
  "the report's totals by factory role, costliest first",
);

// --- a run recorded before slices prices from its totals
const unsliced = unslicedRun(
  { session_id: S, model: "claude-opus-5-5", ...tokens({ output: M }) },
  [
    { session_id: S, agent_id: "a1", subagent_type: "Explore", description: "look", effort: "high", model: "claude-haiku-5-5", ...tokens({ output: M }) },
    { session_id: S, agent_id: null, subagent_type: "Explore", description: "never launched", effort: null, model: null, ...tokens({}) },
  ],
);
assert.deepEqual(
  spendBreakdown(unsliced, []).rows.map((r) => [r.agentId, r.model, r.effort, r.spend.total]),
  [
    ["", "claude-opus-5-5", "", 20],
    ["a1", "claude-haiku-5-5", "high", 0.5],
  ],
  "an unsliced run counts its lead and each launched agent at their totals",
);
assert.ok(unsliced.every((s) => s.stage === UNSLICED), "under a stage that says it was not sliced");

// --- a report's runs: sliced ones price from their slices, the rest from their totals
const mixed = runSlices(
  [
    { session_id: "sliced", model: "claude-opus-5-5", ...tokens({ output: 9 * M }) },
    { session_id: "old", model: "claude-opus-5-5", ...tokens({ output: M }) },
  ],
  [],
  [{ session_id: "sliced", agent_id: "", stage: "pr", model: "claude-opus-5-5", effort: "", turns: 1, ...tokens({ output: 2 * M }) }],
);
assert.deepEqual(mixed.unsliced.map((r) => r.session_id), ["old"], "only the run without slices is unsliced");
assert.equal(sumSpend(priceSlices(mixed.slices, [])).total, 60, "a sliced run counts its slices, not its totals");

console.log("spend regressions passed");
