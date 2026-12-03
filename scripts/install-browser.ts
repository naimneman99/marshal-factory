import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { loadLimits } from "../lib/config";
import { localBrowserServer, withCodexBrowser } from "../lib/local-browser";
import { BROWSER_SERVER } from "../lib/sandbox";
import { LOCAL_SCREENSHOT_DIR } from "../lib/screenshot-files";

// Gives threads that run on this machine the headless browser sandboxes have: the pinned
// Playwright MCP under ~/.local, the Chromium that version drives, and the `playwright` server in
// the user-level config of Claude Code and Codex, which local factory threads read. The server
// reaches only localhost, as in a sandbox. Re-running replaces the server with the current pin.
//   bun scripts/install-browser.ts

const prefix = join(homedir(), ".local");
const version = loadLimits().sandbox.playwrightMcpVersion;
const run = (command: string, args: string[], cwd?: string) => execFileSync(command, args, { cwd, stdio: "inherit" });
const has = (bin: string) => {
  try {
    execFileSync("/usr/bin/which", [bin], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};

run("npm", ["i", "-g", "--prefix", prefix, `@playwright/mcp@${version}`]);
const packageDir = join(execFileSync("npm", ["root", "-g", "--prefix", prefix], { encoding: "utf8" }).trim(), "@playwright/mcp");
// The playwright CLI bundled with the pinned package installs the Chromium that exact version drives.
// Its OS libraries come from the system: `--with-deps` only knows apt.
run("npx", ["--no-install", "playwright", "install", "chromium"], packageDir);
mkdirSync(LOCAL_SCREENSHOT_DIR, { recursive: true });
console.log(`installed @playwright/mcp@${version} in ${prefix}; screenshots go to ${LOCAL_SCREENSHOT_DIR}`);
if (!process.env.PATH?.split(":").includes(join(prefix, "bin"))) console.log(`warning   ${join(prefix, "bin")} is not on PATH; the threads' T3 server needs it there`);

if (has("claude")) {
  try {
    execFileSync("claude", ["mcp", "remove", "--scope", "user", BROWSER_SERVER], { stdio: "ignore" });
  } catch {
    // not registered yet
  }
  run("claude", ["mcp", "add-json", "--scope", "user", BROWSER_SERVER, JSON.stringify({ type: "stdio", ...localBrowserServer })]);
} else {
  console.log("skipped   Claude Code: no claude on PATH");
}

const codexConfig = join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "config.toml");
if (has("codex") || existsSync(codexConfig)) {
  const before = existsSync(codexConfig) ? readFileSync(codexConfig, "utf8") : "";
  const after = withCodexBrowser(before);
  if (after === before) console.log(`unchanged ${codexConfig}`);
  else {
    mkdirSync(join(codexConfig, ".."), { recursive: true });
    writeFileSync(codexConfig, after);
    console.log(`wrote     [mcp_servers.${BROWSER_SERVER}] in ${codexConfig}`);
  }
} else {
  console.log("skipped   Codex: no codex on PATH");
}
