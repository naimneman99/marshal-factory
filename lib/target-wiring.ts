import { join } from "node:path";
import { REPORT_SERVER, REPORT_STAGE_TOOL } from "./factory";
import { JOB_ENV_HOOK } from "./job-dir";

// How a target repo reaches a factory checkout: Claude Code hooks, the factory-report MCP server.
// Pure, so the installer and the sandbox launch wire the same way from different factory roots.
// The installer commits COMMITTED_ROOT (lib/factory-root.ts); repos wired before it name one
// machine's checkout by absolute path, which re-running the installer replaces.

export type Json = Record<string, unknown>;
type HookEntry = {
  matcher?: string;
  hooks: { type: string; command: string; async?: boolean; timeout?: number }[];
};

/** Ours, per event, in order. PostToolUse takes every tool so the reporter can send usage snapshots. */
function hooksFor(root: string): Record<string, HookEntry[]> {
  const report = `bun "${join(root, "hooks/report.ts")}"`;
  const reporter = { type: "command", command: report, async: true, timeout: 20 };
  const jobEnv = { type: "command", command: `${report} ${JOB_ENV_HOOK}`, timeout: 10 };
  return {
    SessionStart: [{ hooks: [jobEnv] }, { hooks: [reporter] }],
    PreToolUse: [{ matcher: "Agent", hooks: [reporter] }],
    PostToolUse: [{ hooks: [reporter] }],
    SubagentStop: [{ hooks: [reporter] }],
    Stop: [{ hooks: [reporter] }],
    SessionEnd: [{ hooks: [reporter] }],
  };
}

/** hooks/budget.ts counts as ours so rewiring a repo from before the cap was removed drops it. */
const isOurs = (entry: HookEntry) => entry.hooks?.some((hook) => /hooks\/(report|budget)\.ts/.test(hook.command ?? ""));

export function withHooks(settings: Json, root: string): Json {
  const hooks = { ...((settings.hooks as Record<string, HookEntry[]>) ?? {}) };
  for (const [event, ours] of Object.entries(hooksFor(root))) {
    hooks[event] = [...(hooks[event] ?? []).filter((entry) => !isOurs(entry)), ...ours];
  }
  const permissions = (settings.permissions as Json) ?? {};
  const allow = new Set([...((permissions.allow as string[]) ?? []), REPORT_STAGE_TOOL]);
  const enabled = new Set([...((settings.enabledMcpjsonServers as string[]) ?? []), REPORT_SERVER]);
  return {
    ...settings,
    enabledMcpjsonServers: [...enabled],
    permissions: { ...permissions, allow: [...allow] },
    hooks,
  };
}

export const reportServer = (root: string) => ({ command: "bun", args: [join(root, "mcp/factory-report.ts")] });

/** Claude Code's hooks report its stages, so its server only validates. */
export function withServer(mcp: Json, root: string): Json {
  return { ...mcp, mcpServers: { ...((mcp.mcpServers as Json) ?? {}), [REPORT_SERVER]: { ...reportServer(root), env: { FACTORY_REPORTER: "hook" } } } };
}

/**
 * The factory roots a repo's committed wiring points at, read from its settings and .mcp.json text:
 * a checkout's absolute path, or a path under $HOME or ${HOME} as written, such as COMMITTED_ROOT.
 */
export function wiredRoots(...files: (string | null)[]) {
  const roots = new Set<string>();
  for (const text of files) {
    for (const match of (text ?? "").matchAll(/((?:\$HOME|\$\{HOME\})?\/[^"\s]*?)\/(?:hooks\/(?:report|budget)|mcp\/factory-report)\.ts/g)) roots.add(match[1]!);
  }
  return [...roots];
}

/**
 * The subagents the factory playbook spawns to write code: implementing tools only, so they carry
 * no MCP or skill schemas (docs/research/session-floor.md). One source in this checkout; the UI
 * variant adds the playwright server for work that changes a page. A target repo commits copies
 * and a sandbox gets them at user level.
 */
export const IMPLEMENTER_AGENT = "factory-implementer";
export const implementerSource = (root: string) => join(root, `agents/${IMPLEMENTER_AGENT}.md`);

/** Agent file contents by path under a .claude directory. */
export function implementerAgents(source: string): Record<string, string> {
  const ui = source
    .replace(/^name: .*$/m, `name: ${IMPLEMENTER_AGENT}-ui`)
    .replace(/^(description: .*)$/m, "$1 This variant also drives the playwright browser, for work that changes a page.")
    .replace(/^(tools: .*)$/m, "$1, mcp__playwright");
  if (!/^tools: .*mcp__playwright$/m.test(ui)) throw new Error(`${IMPLEMENTER_AGENT}.md needs a tools line`);
  return { [`agents/${IMPLEMENTER_AGENT}.md`]: source, [`agents/${IMPLEMENTER_AGENT}-ui.md`]: ui };
}

export const json = (value: Json) => `${JSON.stringify(value, null, 2)}\n`;
