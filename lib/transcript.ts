import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { START_STAGE, type SpendSlice, type Usage } from "./events";
import { REPORT_STAGE_TOOL } from "./factory";
import type { JobHost } from "./host";

type LineUsage = {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_creation?: { ephemeral_1h_input_tokens?: number };
};

type Line = {
  requestId?: string;
  timestamp?: string;
  effort?: string;
  message?: { id?: string; model?: string; content?: unknown; usage?: LineUsage };
};

export const readTranscript = (path: string | null | undefined) =>
  path && existsSync(path) ? readFileSync(path, "utf8") : "";

/** When the lead entered a stage, in ms since the epoch. */
export type StageMark = { at: number; stage: string };

export type TranscriptUsage = { usage: Usage; slices: SpendSlice[]; timeline: StageMark[] };

type Message = { at: number; effort: string; model: string | undefined; usage: LineUsage; report: StageMark | undefined };

const TOKEN_KEYS = ["input", "output", "cacheRead", "cacheWrite", "cacheWrite1h"] as const;

/** The stage a report_stage call in this line's content moves to, if it makes one. */
function reportedStage(content: unknown) {
  if (!Array.isArray(content)) return undefined;
  let stage: string | undefined;
  for (const block of content as { type?: string; name?: string; input?: { stage?: unknown } }[]) {
    if (block?.type === "tool_use" && block.name === REPORT_STAGE_TOOL && typeof block.input?.stage === "string") stage = block.input.stage;
  }
  return stage;
}

/** The lead's stage at a moment: the last mark at or before it, else the start. */
export function stageAt(timeline: readonly StageMark[], at: number) {
  let stage = START_STAGE;
  for (const mark of timeline) if (mark.at <= at) stage = mark.stage;
  return stage;
}

/**
 * A transcript's usage, in total and per stage × model × effort. One API message spans several
 * JSONL lines that repeat its usage, so each message id counts once: its last line's usage, its
 * first line's timestamp and effort. The lead's stage moves when it calls report_stage: that
 * message is billed to the stage before, every later one to the new stage, and `timeline` records
 * the moves. A subagent passes the lead's timeline and takes the stage in force when each of its
 * messages was sent. `<synthetic>` messages are no API call and count nowhere.
 */
export function readUsage(transcript: string, leadTimeline?: readonly StageMark[]): TranscriptUsage {
  const messages = new Map<string, Message>();
  for (const raw of transcript.split("\n")) {
    if (!raw.includes('"usage"')) continue;
    let line: Line;
    try {
      line = JSON.parse(raw) as Line;
    } catch {
      continue;
    }
    const message = line.message;
    if (!message?.usage || message.model === "<synthetic>") continue;
    const key = message.id ?? line.requestId ?? raw;
    const stage = reportedStage(message.content);
    const report = stage ? { at: Date.parse(line.timestamp ?? ""), stage } : undefined;
    const seen = messages.get(key);
    // Later lines of the same message carry the final output count.
    if (seen) Object.assign(seen, { usage: message.usage, model: message.model ?? seen.model, report: report ?? seen.report });
    else messages.set(key, { at: Date.parse(line.timestamp ?? ""), effort: line.effort ?? "", model: message.model, usage: message.usage, report });
  }

  const usage: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, model: "unknown" };
  const slices = new Map<string, SpendSlice>();
  const timeline: StageMark[] = [];
  let current = START_STAGE;
  for (const m of messages.values()) {
    const tokens = {
      input: m.usage.input_tokens ?? 0,
      output: m.usage.output_tokens ?? 0,
      cacheRead: m.usage.cache_read_input_tokens ?? 0,
      cacheWrite: m.usage.cache_creation_input_tokens ?? 0,
      cacheWrite1h: m.usage.cache_creation?.ephemeral_1h_input_tokens ?? 0,
    };
    const stage = leadTimeline ? stageAt(leadTimeline, m.at) : current;
    const model = m.model ?? "unknown";
    const key = `${stage}\0${model}\0${m.effort}`;
    const slice = slices.get(key) ?? { stage, model, effort: m.effort, turns: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 };
    slices.set(key, slice);
    slice.turns += 1;
    for (const k of TOKEN_KEYS) {
      slice[k] += tokens[k];
      usage[k] += tokens[k];
    }
    if (m.model) usage.model = m.model;
    if (!leadTimeline && m.report) {
      timeline.push(m.report);
      current = m.report.stage;
    }
  }
  return { usage, slices: [...slices.values()], timeline };
}

type Meta = { toolUseId?: string; effort?: string };

/** The meta file can be caught mid-write; then the agent is counted by id alone until the next snapshot. */
async function readMeta(metaPath: string, host: JobHost): Promise<Meta> {
  try {
    return JSON.parse((await host.readFile(metaPath)) ?? "") as Meta;
  } catch {
    return {};
  }
}

export type SubagentTranscript = {
  agentId: string;
  toolUseId: string | undefined;
  effort: string | undefined;
  usage: Usage;
  slices: SpendSlice[];
};

/**
 * Claude Code writes each subagent's transcript to <session dir>/<session id>/subagents/agent-<id>.jsonl
 * as it runs, next to a .meta.json naming the Agent tool_use that spawned it and its effort. Each
 * subagent message is billed to the lead's stage when it was sent, from `leadTimeline`.
 */
export async function subagentTranscripts(
  transcriptPath: string,
  sessionId: string,
  host: JobHost,
  leadTimeline: readonly StageMark[],
): Promise<SubagentTranscript[]> {
  const dir = join(dirname(transcriptPath), sessionId, "subagents");
  if (!(await host.exists(dir))) return [];
  const names = (await host.list(dir)).filter((name) => name.startsWith("agent-") && name.endsWith(".jsonl"));
  const all = await Promise.all(
    names.map(async (name) => {
      const agentId = name.slice("agent-".length, -".jsonl".length);
      const path = join(dir, name);
      const text = await host.readFile(path);
      if (text === null) throw new Error(`${path} vanished while it was read`);
      const meta = await readMeta(join(dir, `agent-${agentId}.meta.json`), host);
      const { usage, slices } = readUsage(text, leadTimeline);
      return { agentId, toolUseId: meta.toolUseId, effort: meta.effort, usage, slices };
    }),
  );
  return all.filter((s) => s.usage.model !== "unknown");
}

/** Where Claude Code keeps a session's transcript: the cwd with every / and . turned into -. */
export function transcriptPathFor(run: { session_id: string; cwd: string | null; transcript_path: string | null }) {
  if (run.transcript_path) return run.transcript_path;
  if (!run.cwd) return undefined;
  return join(homedir(), ".claude/projects", run.cwd.replace(/[/.]/g, "-"), `${run.session_id}.jsonl`);
}

/** Hooks fired inside a subagent may point at its own transcript; usage starts from the session's. */
export function mainTranscript(path: string | undefined, sessionId: string) {
  if (!path) return undefined;
  const marker = `/${sessionId}/subagents/`;
  const at = path.indexOf(marker);
  return at === -1 ? path : `${path.slice(0, at)}/${sessionId}.jsonl`;
}
