/**
 * The session floor: what a subagent carries on its first turn before its brief does any work.
 * Each variant runs `claude -p` in a repo, has it spawn one subagent told to reply OK, and reads
 * that subagent's first-turn usage from its transcript. Results feed docs/research/session-floor.md.
 *
 *   bun scripts/session-floor.ts [--cwd <repo>] [--only <variant>,...]
 *
 * Every run is a real Claude Code session on your account (a few cents each).
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const IMPLEMENT_TOOLS = ["Bash", "Read", "Edit", "Write", "Grep", "Glob"];
const PROBE = "Reply OK and nothing else.";

type AgentDef = { description: string; prompt: string; model: string; tools?: string[] };
type Variant = { name: string; what: string; agent: AgentDef; flags?: string[]; settings?: object; env?: Record<string, string> };

/** An agent file's frontmatter and body as an --agents entry. Only the keys the probe needs. */
function agentFile(path: string): AgentDef {
  const [, front, body] = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(readFileSync(path, "utf8"))!;
  const field = (key: string) => new RegExp(`^${key}: (.*)$`, "m").exec(front!)?.[1]?.trim();
  return { description: field("description")!, prompt: body!.trim(), model: field("model") ?? "opus", tools: field("tools")?.split(/,\s*/) };
}

/** Every plugin the user enables, turned off for one session. */
function pluginsOff() {
  const settings = join(homedir(), ".claude/settings.json");
  const enabled = existsSync(settings) ? ((JSON.parse(readFileSync(settings, "utf8")) as { enabledPlugins?: Record<string, boolean> }).enabledPlugins ?? {}) : {};
  return { enabledPlugins: Object.fromEntries(Object.keys(enabled).map((id) => [id, false])) };
}

const allTools: AgentDef = { description: "Probe with every tool, as pstack:poteto-agent has.", prompt: PROBE, model: "opus" };
const implementTools: AgentDef = { ...allTools, description: "Probe limited to implementing tools.", tools: IMPLEMENT_TOOLS };
const implementer = agentFile(join(import.meta.dirname, "../agents/factory-implementer.md"));

const VARIANTS: Variant[] = [
  { name: "default", what: "every tool, every MCP server, plugins, skills, CLAUDE.md", agent: allTools },
  { name: "tools", what: `tools: ${IMPLEMENT_TOOLS.join(", ")}`, agent: implementTools },
  { name: "tools+playwright", what: "implementing tools plus the playwright server's tools", agent: { ...implementTools, tools: [...IMPLEMENT_TOOLS, "mcp__playwright"] } },
  { name: "no-mcp", what: "every tool, --strict-mcp-config (no MCP servers)", agent: allTools, flags: ["--strict-mcp-config"] },
  { name: "no-plugins", what: "every tool, every enabled plugin turned off", agent: allTools, settings: pluginsOff() },
  { name: "no-skills", what: "every tool, --disable-slash-commands", agent: allTools, flags: ["--disable-slash-commands"] },
  { name: "no-claude-md", what: "every tool, CLAUDE_CODE_DISABLE_CLAUDE_MDS=1", agent: allTools, env: { CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1" } },
  { name: "factory-implementer", what: "agents/factory-implementer.md as shipped", agent: implementer },
  { name: "floor", what: "factory-implementer, no MCP, no plugins, no skills, no CLAUDE.md", agent: implementer, flags: ["--strict-mcp-config", "--disable-slash-commands"], settings: pluginsOff(), env: { CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1" } },
];

type Usage = { input_tokens: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number };

const projectDir = (cwd: string) => join(homedir(), ".claude/projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));

/** The first assistant turn's usage in a transcript. */
function firstTurn(path: string) {
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.includes('"usage"')) continue;
    const entry = JSON.parse(line) as { type?: string; message?: { usage?: Usage } };
    if (entry.type === "assistant" && entry.message?.usage) return entry.message.usage;
  }
  throw new Error(`no assistant turn in ${path}`);
}

function measure(cwd: string, variant: Variant) {
  const instruction = 'Call the Agent tool exactly once, with subagent_type "probe", description "probe" and prompt "Reply OK". Then reply DONE.';
  // Hooks off: a repo wired to the factory would otherwise report the probe as a factory session.
  const settings = JSON.stringify({ ...variant.settings, disableAllHooks: true });
  const run = spawnSync(
    "claude",
    ["-p", instruction, "--agents", JSON.stringify({ probe: variant.agent }), "--model", "haiku", "--output-format", "json", "--settings", settings, ...(variant.flags ?? [])],
    { cwd, env: { ...process.env, ...variant.env }, encoding: "utf8", timeout: 600_000, maxBuffer: 64 * 1024 * 1024 },
  );
  if (run.status !== 0) throw new Error(`${variant.name}: claude exited ${run.status}\n${run.stderr}${run.stdout.slice(-2000)}`);
  const { session_id } = JSON.parse(run.stdout) as { session_id: string };
  const dir = join(projectDir(cwd), session_id, "subagents");
  const transcript = existsSync(dir) ? readdirSync(dir).find((f) => f.endsWith(".jsonl")) : undefined;
  if (!transcript) throw new Error(`${variant.name}: the session spawned no subagent (${dir})`);
  const usage = firstTurn(join(dir, transcript));
  const total = usage.input_tokens + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0);
  return { total, usage };
}

const { values } = parseArgs({ options: { cwd: { type: "string" }, only: { type: "string" } } });
const cwd = resolve(values.cwd ?? process.cwd());
const only = values.only?.split(",");
const chosen = VARIANTS.filter((v) => !only || only.includes(v.name));
if (only && chosen.length !== only.length) throw new Error(`unknown variant in --only; known: ${VARIANTS.map((v) => v.name).join(", ")}`);

console.log(`claude ${spawnSync("claude", ["--version"], { encoding: "utf8" }).stdout.trim()} in ${cwd}\n`);
console.log("| variant | first-turn tokens | Δ vs default | what it changes |\n| --- | ---: | ---: | --- |");
let base: number | undefined;
for (const variant of chosen) {
  const { total } = measure(cwd, variant);
  base ??= variant.name === "default" ? total : undefined;
  const delta = base === undefined ? "" : `${total - base >= 0 ? "+" : ""}${(total - base).toLocaleString("en-US")}`;
  console.log(`| ${variant.name} | ${total.toLocaleString("en-US")} | ${delta} | ${variant.what} |`);
}
