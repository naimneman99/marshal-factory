import "./test-guard";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { COMMITTED_ROOT, ensureLiveCheckout, linkSkill, stableRoot } from "../lib/factory-root";
import { implementerAgents, implementerSource, json, wiredRoots, withHooks, withServer, type Json } from "../lib/target-wiring";

// Committed wiring names the stable root, so it works on every machine; re-running install-target
// moves a repo wired with one machine's absolute path onto it and keeps the repo's own entries.

const temp = realpathSync(mkdtempSync(join(tmpdir(), "target-wiring-")));
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
const write = (path: string, text: string) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
};

const old = "/Users/someone/marshal-factory";
const oldSettings: Json = {
  permissions: { allow: ["Bash(ls:*)"] },
  hooks: {
    PreToolUse: [
      { hooks: [{ type: "command", command: `bun "${old}/hooks/budget.ts"`, timeout: 10 }] },
      { matcher: "Agent", hooks: [{ type: "command", command: `bun "${old}/hooks/report.ts"`, async: true, timeout: 20 }] },
      { matcher: "Bash", hooks: [{ type: "command", command: "echo theirs" }] },
    ],
    Stop: [{ hooks: [{ type: "command", command: `bun "${old}/hooks/report.ts"`, async: true, timeout: 20 }] }],
  },
};
const oldMcp: Json = { mcpServers: { "factory-report": { command: "bun", args: [`${old}/mcp/factory-report.ts`] }, theirs: { command: "theirs" } } };

try {
  // Pure wiring: an old repo moves onto the stable root in place.
  const settings = withHooks(oldSettings, COMMITTED_ROOT);
  const mcp = withServer(oldMcp, COMMITTED_ROOT);
  const text = json(settings) + json(mcp);
  assert.ok(!text.includes(old), "no absolute factory path is left");
  assert.ok(!text.includes("hooks/budget.ts"), "and the old budget hook is gone");
  assert.ok(text.includes("echo theirs") && "theirs" in (mcp.mcpServers as Json), "the repo's own hook and server stay");
  assert.deepEqual((settings.permissions as Json).allow, ["Bash(ls:*)", "mcp__factory-report__report_stage"]);
  const stop = (settings.hooks as Record<string, { hooks: { command: string }[] }[]>).Stop!;
  assert.deepEqual(stop.map((e) => e.hooks[0]!.command), ['bun "${HOME}/.local/share/marshal-factory/hooks/report.ts"'], "one reporter per event, through the stable root");
  const start = (settings.hooks as Record<string, { hooks: { command: string; async?: boolean }[] }[]>).SessionStart!;
  assert.deepEqual(
    start.map((e) => [e.hooks[0]!.command, e.hooks[0]!.async ?? false]),
    [
      ['bun "${HOME}/.local/share/marshal-factory/hooks/report.ts" job-env', false],
      ['bun "${HOME}/.local/share/marshal-factory/hooks/report.ts"', true],
    ],
    "SessionStart exports the job directory synchronously, so CLAUDE_ENV_FILE has it before the first Bash command; the reporter stays async",
  );
  assert.deepEqual((mcp.mcpServers as Json)["factory-report"], { command: "bun", args: ["${HOME}/.local/share/marshal-factory/mcp/factory-report.ts"], env: { FACTORY_REPORTER: "hook" } });
  assert.equal(json(withHooks(settings, COMMITTED_ROOT)) + json(withServer(mcp, COMMITTED_ROOT)), text, "rewiring changes nothing");

  // wiredRoots reads both forms, and not the factory's own project-relative hooks.
  assert.deepEqual(wiredRoots(json(oldSettings), json(oldMcp)), [old]);
  assert.deepEqual(wiredRoots(json(settings), json(mcp)), [COMMITTED_ROOT]);
  assert.deepEqual(wiredRoots('bun "$HOME/.local/share/marshal-factory/hooks/report.ts"'), ["$HOME/.local/share/marshal-factory"]);
  assert.deepEqual(wiredRoots('bun \\"${CLAUDE_PROJECT_DIR}/hooks/report.ts\\"', null), []);

  // ensureLiveCheckout clones the checkout to the stable root; the clone's lifecycle is in rollout-regressions.
  const home = join(temp, "home");
  const checkout = join(temp, "checkout");
  write(join(checkout, "hooks/report.ts"), 'console.log("reported");\n');
  write(join(checkout, "package.json"), '{ "name": "fixture", "private": true }\n');
  for (const args of [["init", "-q"], ["add", "-A"], ["-c", "user.email=f@example.com", "-c", "user.name=f", "commit", "-q", "-m", "fixture"]]) git(checkout, ...args);
  assert.equal(ensureLiveCheckout(checkout, home), "cloned");
  assert.equal(ensureLiveCheckout(checkout, home), "unchanged");

  // linkSkill links a shipped skill into Claude Code's skills through the stable root; a real directory is the user's.
  const skill = join(home, ".claude/skills/factory-issue");
  const skillTarget = join(stableRoot(home), "skills/factory-issue");
  assert.equal(linkSkill("factory-issue", home), "created");
  assert.equal(readlinkSync(skill), skillTarget);
  assert.equal(linkSkill("factory-issue", home), "unchanged");
  rmSync(skill);
  symlinkSync(join(temp, "old-checkout/skills/factory-issue"), skill);
  assert.equal(linkSkill("factory-issue", home), "relinked", "a stale link is replaced");
  assert.equal(readlinkSync(skill), skillTarget);
  rmSync(skill);
  mkdirSync(skill);
  assert.equal(linkSkill("factory-issue", home), "kept");
  assert.ok(!lstatSync(skill).isSymbolicLink(), "and left alone");
  rmSync(skill, { recursive: true });

  // A shell expands the committed hook command to the clone at the stable root.
  const hook = spawnSync("sh", ["-c", stop[0]!.hooks[0]!.command], { env: { ...process.env, HOME: home }, encoding: "utf8" });
  assert.equal(hook.stdout.trim(), "reported", hook.stderr);

  // install-target end to end: an old repo migrates, the link appears, and a second run changes nothing.
  const repo = join(temp, "repo");
  mkdirSync(join(repo, ".git"), { recursive: true });
  write(join(repo, ".claude/settings.json"), json(oldSettings));
  write(join(repo, ".mcp.json"), json(oldMcp));
  const installHome = join(temp, "install-home");
  const install = () =>
    spawnSync("bun", [join(import.meta.dirname, "install-target.ts"), repo], {
      // The real install cache, so cloning the stable root does not download every dependency again.
      env: { ...process.env, HOME: installHome, MARSHAL_FACTORY_CONFIG: join(installHome, "config.json"), BUN_INSTALL_CACHE_DIR: process.env.BUN_INSTALL_CACHE_DIR ?? join(homedir(), ".bun/install/cache") },
      encoding: "utf8",
    });
  const first = install();
  assert.equal(first.status, 0, first.stderr);
  const factory = realpathSync(join(import.meta.dirname, ".."));
  assert.ok(!lstatSync(stableRoot(installHome)).isSymbolicLink(), "the stable root is a clone, not a link");
  assert.equal(git(stableRoot(installHome), "rev-parse", "HEAD"), git(factory, "rev-parse", "HEAD"), "at the installer's commit");
  assert.equal(readFileSync(join(repo, ".claude/settings.json"), "utf8"), json(settings));
  assert.equal(readFileSync(join(repo, ".mcp.json"), "utf8"), json(mcp));
  const agents = implementerAgents(readFileSync(implementerSource(factory), "utf8"));
  assert.deepEqual(Object.keys(agents), ["agents/factory-implementer.md", "agents/factory-implementer-ui.md"]);
  for (const [path, text] of Object.entries(agents)) assert.equal(readFileSync(join(repo, ".claude", path), "utf8"), text, `the repo gets ${path}`);
  assert.match(agents["agents/factory-implementer.md"]!, /^tools: Bash, Read, Edit, Write, Grep, Glob$/m, "the implementer loads only implementing tools");
  assert.match(agents["agents/factory-implementer-ui.md"]!, /^name: factory-implementer-ui$[\s\S]*^tools: Bash, Read, Edit, Write, Grep, Glob, mcp__playwright$/m, "the UI variant adds the browser");
  const second = install();
  assert.equal(second.status, 0, second.stderr);
  assert.ok(!/^(wrote|created|relinked)/m.test(second.stdout), `a second run changes nothing:\n${second.stdout}`);
  console.log("target wiring regressions passed");
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  rmSync(temp, { recursive: true, force: true });
}
