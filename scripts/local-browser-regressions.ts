import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { localBrowserServer, withCodexBrowser } from "../lib/local-browser";
import { browserServer } from "../lib/sandbox";
import { LOCAL_SCREENSHOT_DIR, readScreenshot, screenshotDir } from "../lib/screenshot-files";
import { SCREENSHOT_DIR } from "../lib/screenshots";

// The local headless browser: the sandbox's server writing where this machine's reporter reads.

assert.equal(localBrowserServer.command, browserServer.command);
assert.ok(!localBrowserServer.args.includes("--no-sandbox"), "Chromium keeps its sandbox outside a container");
assert.equal(localBrowserServer.args[localBrowserServer.args.indexOf("--output-dir") + 1], LOCAL_SCREENSHOT_DIR, "screenshots land where the local reporter reads");
for (const flag of ["--headless", "--isolated", "--proxy-server", "--proxy-bypass"]) {
  assert.equal(
    localBrowserServer.args[localBrowserServer.args.indexOf(flag) + 1],
    browserServer.args[browserServer.args.indexOf(flag) + 1],
    `${flag} matches the sandbox, so a local page reaches only localhost too`,
  );
}
assert.equal(screenshotDir(), existsSync(dirname(SCREENSHOT_DIR)) ? SCREENSHOT_DIR : LOCAL_SCREENSHOT_DIR, "the sandbox's dir inside one, the local one elsewhere");

// Codex's config: one browser table, replaced on a re-run, every other table kept.
const server = { command: "playwright-mcp", args: ["--headless"] };
const table = '[mcp_servers.playwright]\ncommand = "playwright-mcp"\nargs = ["--headless"]\n';
assert.equal(withCodexBrowser("", server), table, "an empty config gets just the table");
const existing = [
  'model = "gpt-5"',
  "",
  "[mcp_servers.playwright]",
  'command = "old"',
  "",
  "[mcp_servers.playwright.env]",
  'X = "1"',
  "",
  "[mcp_servers.other]",
  'command = "other"',
  "",
].join("\n");
const updated = withCodexBrowser(existing, server);
assert.equal(updated, `model = "gpt-5"\n\n[mcp_servers.other]\ncommand = "other"\n\n${table}`, "the old table and its subtables go; the rest stays");
assert.equal(withCodexBrowser(updated, server), updated, "a re-run changes nothing");

// The reporter reads a screenshot from the local dir like the sandbox's.
const dir = mkdtempSync(join(tmpdir(), "local-browser-"));
try {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "page.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]));
  assert.equal(readScreenshot("page.png", dir).ok, true);
  assert.equal(readScreenshot("../etc/passwd", dir).ok, false, "nothing outside the dir");
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log("local browser regressions passed");
