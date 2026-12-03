import { BROWSER_SERVER, browserServer } from "./sandbox";
import { SCREENSHOT_DIR } from "./screenshots";
import { LOCAL_SCREENSHOT_DIR } from "./screenshot-files";

// The headless browser for threads that run on the runner's own machine, wired by
// scripts/install-browser.ts: the sandbox's server, with the same localhost-only proxy, writing
// where the reporter reads on this machine. Chromium keeps its own sandbox here, as the threads
// run as the owner and not as root.

export const localBrowserServer = {
  command: browserServer.command,
  args: browserServer.args.filter((arg) => arg !== "--no-sandbox").map((arg) => (arg === SCREENSHOT_DIR ? LOCAL_SCREENSHOT_DIR : arg)),
};

/** Codex's config with the browser server as its only `[mcp_servers.playwright]` table; every other table stays as it was. */
export function withCodexBrowser(toml: string, server: { command: string; args: string[] } = localBrowserServer) {
  const ours = (header: string) => header === `[mcp_servers.${BROWSER_SERVER}]` || header.startsWith(`[mcp_servers.${BROWSER_SERVER}.`);
  const kept: string[] = [];
  let skipping = false;
  for (const line of toml.split("\n")) {
    const header = /^\s*\[\[?[^\]]+\]\]?\s*$/.test(line) ? line.trim() : null;
    if (header) skipping = ours(header);
    if (!skipping) kept.push(line);
  }
  const rest = kept.join("\n").trimEnd();
  const table = `[mcp_servers.${BROWSER_SERVER}]\ncommand = ${JSON.stringify(server.command)}\nargs = ${JSON.stringify(server.args)}\n`;
  return rest ? `${rest}\n\n${table}` : table;
}
