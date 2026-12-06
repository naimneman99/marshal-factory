import "./test-guard";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPORT_STAGE_TOOL } from "../lib/factory";
import { localHost } from "../lib/host";
import { readUsage, subagentTranscripts, transcriptPathFor } from "../lib/transcript";

const T0 = Date.parse("2026-12-05T10:00:00.000Z");
const at = (s: number) => new Date(T0 + s * 1000).toISOString();

type Tokens = { input: number; output: number; read?: number; hour?: number; minutes?: number };
const line = (id: string, second: number, t: Tokens, extra: { effort?: string; model?: string; content?: unknown[] } = {}) =>
  JSON.stringify({
    type: "assistant",
    timestamp: at(second),
    effort: extra.effort,
    message: {
      id,
      model: extra.model ?? "claude-opus-5-5",
      content: extra.content ?? [{ type: "text", text: "..." }],
      usage: {
        input_tokens: t.input,
        output_tokens: t.output,
        cache_read_input_tokens: t.read ?? 10,
        cache_creation_input_tokens: (t.hour ?? 0) + (t.minutes ?? 1),
        cache_creation: { ephemeral_1h_input_tokens: t.hour ?? 0, ephemeral_5m_input_tokens: t.minutes ?? 1 },
      },
    },
  });
const report = (stage: string) => [{ type: "tool_use", id: `toolu_${stage}`, name: REPORT_STAGE_TOOL, input: { stage, summary: "s" } }];

// The lead: two stage reports make three stages, the first being "start".
const medium = { effort: "medium" };
const lead = [
  line("m1", 1, { input: 5, output: 1, hour: 100, minutes: 20 }, medium),
  line("m1", 1.5, { input: 5, output: 7, hour: 100, minutes: 20 }, medium),
  line("m2", 2, { input: 3, output: 2 }, medium),
  line("m2", 2.5, { input: 3, output: 4 }, { ...medium, content: report("triage") }),
  line("m3", 3, { input: 1, output: 1, hour: 50, minutes: 0 }, medium),
  line("m4", 4, { input: 1, output: 1 }, { ...medium, content: report("implementing") }),
  line("m5", 5, { input: 2, output: 2 }, medium),
  line("syn", 6, { input: 0, output: 0 }, { model: "<synthetic>" }),
  "not json",
  JSON.stringify({ type: "user" }),
].join("\n");

const slice = (stage: string, effort: string, turns: number, t: { input: number; output: number; cacheRead: number; cacheWrite: number; cacheWrite1h: number }) => ({
  stage,
  model: "claude-opus-5-5",
  effort,
  turns,
  ...t,
});

const read = readUsage(lead);
assert.deepEqual(
  read.usage,
  { input: 12, output: 15, cacheRead: 50, cacheWrite: 173, cacheWrite1h: 150, model: "claude-opus-5-5" },
  "each message id counts once, with its last line's output; <synthetic> counts nowhere",
);
assert.deepEqual(
  read.timeline,
  [
    { at: T0 + 2500, stage: "triage" },
    { at: T0 + 4000, stage: "implementing" },
  ],
  "each report_stage call marks when the lead moved",
);
assert.deepEqual(
  read.slices,
  [
    slice("start", "medium", 2, { input: 8, output: 11, cacheRead: 20, cacheWrite: 121, cacheWrite1h: 100 }),
    slice("triage", "medium", 2, { input: 2, output: 2, cacheRead: 20, cacheWrite: 51, cacheWrite1h: 50 }),
    slice("implementing", "medium", 1, { input: 2, output: 2, cacheRead: 10, cacheWrite: 1, cacheWrite1h: 0 }),
  ],
  "the message that reports a stage is billed to the stage before it, every later one to the new stage",
);

// A subagent at another effort, spanning the lead's move to implementing by its timestamps.
const sub = [
  line("s1", 3.5, { input: 100, output: 50, hour: 1000, minutes: 0 }, { effort: "high", model: "claude-sonnet-5-5" }),
  line("s2", 4.5, { input: 10, output: 5 }, { effort: "high", model: "claude-sonnet-5-5" }),
].join("\n");

const dir = mkdtempSync(join(tmpdir(), "transcript-"));
try {
  const main = join(dir, "s1.jsonl");
  writeFileSync(main, lead);
  const subs = join(dir, "s1", "subagents");
  mkdirSync(subs, { recursive: true });
  writeFileSync(join(subs, "agent-a1.jsonl"), sub);
  writeFileSync(join(subs, "agent-a1.meta.json"), JSON.stringify({ toolUseId: "toolu_1", effort: "high", finished: false }));
  writeFileSync(join(subs, "agent-a2.jsonl"), JSON.stringify({ type: "user" }));
  writeFileSync(join(subs, "agent-a3.jsonl"), line("y", 1, { input: 1, output: 1 }));
  writeFileSync(join(subs, "agent-a3.meta.json"), '{"toolUse');
  const sonnet = (stage: string, turns: number, t: Parameters<typeof slice>[3]) => ({ ...slice(stage, "high", turns, t), model: "claude-sonnet-5-5" });
  assert.deepEqual(
    (await subagentTranscripts(main, "s1", localHost, read.timeline)).sort((a, b) => a.agentId.localeCompare(b.agentId)),
    [
      {
        agentId: "a1",
        toolUseId: "toolu_1",
        effort: "high",
        usage: { input: 110, output: 55, cacheRead: 20, cacheWrite: 1001, cacheWrite1h: 1000, model: "claude-sonnet-5-5" },
        slices: [
          sonnet("triage", 1, { input: 100, output: 50, cacheRead: 10, cacheWrite: 1000, cacheWrite1h: 1000 }),
          sonnet("implementing", 1, { input: 10, output: 5, cacheRead: 10, cacheWrite: 1, cacheWrite1h: 0 }),
        ],
      },
      {
        agentId: "a3",
        toolUseId: undefined,
        effort: undefined,
        usage: { input: 1, output: 1, cacheRead: 10, cacheWrite: 1, cacheWrite1h: 0, model: "claude-opus-5-5" },
        slices: [slice("start", "", 1, { input: 1, output: 1, cacheRead: 10, cacheWrite: 1, cacheWrite1h: 0 })],
      },
    ],
    "a subagent's messages take the lead's stage at their time and its effort from the meta file; ones without usage are skipped, and a half-written meta file does not throw",
  );
} finally {
  rmSync(dir, { recursive: true, force: true });
}

assert.match(
  transcriptPathFor({ session_id: "abc", cwd: "/Users/jan/.t3/worktrees/demo/factory-FAC-5", transcript_path: null })!,
  /\.claude\/projects\/-Users-jan--t3-worktrees-demo-factory-FAC-5\/abc\.jsonl$/,
  "an old run without a recorded path still finds its transcript",
);
console.log("transcript regressions passed");
