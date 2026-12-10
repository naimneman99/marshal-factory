import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CONFIG_PATH } from "../lib/config";
import { COMMITTED_ROOT, ensureLiveCheckout, stableRoot } from "../lib/factory-root";
import { implementerAgents, implementerSource, json, withHooks, withServer, type Json } from "../lib/target-wiring";

// Wires a target repo to the factory: hooks, the factory-report MCP server and the implementer agents.
// Hooks and server name the stable root, the live checkout cloned from this one when missing, so the
// committed files work on every machine. Re-running converges on the same files and merges with what the
// repo already has, replacing wiring that names a checkout by absolute path.

const root = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");

const readJson = (path: string): Json =>
  existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Json) : {};

function write(path: string, content: string) {
  if (existsSync(path) && readFileSync(path, "utf8") === content) {
    console.log(`unchanged ${path}`);
    return;
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  console.log(`wrote     ${path}`);
}

const target = process.argv[2];
if (!target || !existsSync(join(target, ".git"))) {
  console.error("usage: bun scripts/install-target.ts <path to a git repo>");
  process.exit(1);
}

// Cleanup walks the repos listed in the config; the file holds secrets, so it stays owner-only.
const configPath = CONFIG_PATH;
const config = readJson(configPath);
const factory = (config.factory as Json | undefined) ?? {};
const repo = resolve(target);
if (!existsSync(configPath)) {
  console.log(`skipped   factory.repos: ${configPath} does not exist yet; add ${repo} there by hand`);
} else if (!((factory.repos as string[] | undefined) ?? []).includes(repo)) {
  factory.repos = [...((factory.repos as string[] | undefined) ?? []), repo];
  writeFileSync(configPath, json({ ...config, factory }));
  chmodSync(configPath, 0o600);
  console.log(`added     ${repo} to factory.repos in ${configPath}`);
}

const live = ensureLiveCheckout(root);
console.log(`${live.padEnd(9)} ${stableRoot()}${live === "unchanged" ? "" : `, cloned from ${root}`}`);

const settingsPath = join(target, ".claude/settings.json");
write(settingsPath, json(withHooks(readJson(settingsPath), COMMITTED_ROOT)));
const mcpPath = join(target, ".mcp.json");
write(mcpPath, json(withServer(readJson(mcpPath), COMMITTED_ROOT)));
// Claude Code reads agents only from .claude/agents, so the repo commits copies; rerun to update them.
for (const [path, text] of Object.entries(implementerAgents(readFileSync(implementerSource(root), "utf8")))) write(join(target, ".claude", path), text);
// The factory's own playbook reaches every launch; a repo's .agents/playbooks/factory.md only holds
// notes about that repo, so wiring never writes or overwrites it.

// Claude Code puts isolated subagents in .claude/worktrees/; linting them breaks the repo's lint.
const eslintConfig = ["eslint.config.mjs", "eslint.config.js", "eslint.config.ts"]
  .map((name) => join(target, name))
  .find(existsSync);
if (eslintConfig) {
  const text = readFileSync(eslintConfig, "utf8");
  if (text.includes(".claude/")) console.log(`unchanged ${eslintConfig}`);
  else if (text.includes("globalIgnores([")) write(eslintConfig, text.replace("globalIgnores([", 'globalIgnores([\n    ".claude/**",'));
  else console.log(`skipped   ${eslintConfig}: add ".claude/**" to its ignores by hand`);
}
