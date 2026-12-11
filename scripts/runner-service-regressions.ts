import "./test-guard";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { stableRoot } from "../lib/factory-root";
import { journalArgs, LAUNCHD_LOG, launchdPlist, lingerOn, PANEL_UNIT, panelUnit, servicePath, SYSTEMD_UNIT, systemdUnit } from "../lib/runner-service";

const spec = {
  bun: "/home/ada/.bun/bin/bun",
  root: "/home/ada/marshal-factory",
  path: servicePath(["/home/ada/.bun/bin", "/usr/bin"]),
  home: "/home/ada",
  t3: "/home/ada/.t3/bin/t3",
};

assert.equal(spec.path, "/home/ada/.bun/bin:/usr/bin:/bin:/usr/sbin:/sbin", "the tools' directories first, each once, then the system ones");

assert.equal(
  systemdUnit(spec),
  `[Unit]
Description=marshal-factory runner

[Service]
WorkingDirectory=/home/ada/marshal-factory
ExecStart="/home/ada/.bun/bin/bun" "/home/ada/marshal-factory/runner/index.ts"
Environment="PATH=/home/ada/.bun/bin:/usr/bin:/bin:/usr/sbin:/sbin"
Environment="HOME=/home/ada"
Environment="T3CODE_CLI_PATH=/home/ada/.t3/bin/t3"
Restart=always
RestartSec=10

[Install]
WantedBy=default.target
`,
  "a user unit that starts bun on the runner in the checkout and restarts it",
);

const odd = systemdUnit({ ...spec, root: '/home/ada/my "100%" $factory', t3: "C:\\t3" });
assert.match(odd, /^WorkingDirectory=\/home\/ada\/my "100%%" \$factory$/m, "WorkingDirectory takes the rest of the line, with % escaped");
assert.match(odd, /^ExecStart="\/home\/ada\/.bun\/bin\/bun" "\/home\/ada\/my \\"100%%\\" \$\$factory\/runner\/index.ts"$/m, "ExecStart quotes, escapes % and $");
assert.match(odd, /^Environment="T3CODE_CLI_PATH=C:\\\\t3"$/m, "a backslash is escaped");

const plist = launchdPlist({ ...spec, root: "/Users/ada/a&b" });
assert.match(plist, /<key>Label<\/key><string>com\.marshal-factory\.runner<\/string>/);
assert.match(plist, /<string>\/Users\/ada\/a&amp;b\/runner\/index\.ts<\/string>/, "the plist escapes XML");
assert.match(plist, new RegExp(`<key>StandardOutPath</key><string>${LAUNCHD_LOG}</string>`), "launchd logs to the file");
assert.ok(LAUNCHD_LOG.startsWith(homedir()));

assert.equal(lingerOn("Linger=yes\n"), true);
assert.equal(lingerOn("Linger=no\n"), false);
assert.equal(lingerOn(""), false, "no answer from loginctl counts as off, so the hint shows");

assert.deepEqual(
  journalArgs(new Date("2026-11-30T12:00:00.900Z")),
  ["--user", "-u", SYSTEMD_UNIT, "-o", "cat", "--no-pager", "--since", "@1796040000"],
  "the journal from the restart's second on, bare messages only",
);

// The panel's unit serves the live checkout's build on the port `tailscale serve` fronts.
assert.equal(
  panelUnit({ bun: spec.bun, root: "/home/ada/.local/share/marshal-factory", path: spec.path, home: spec.home }),
  `[Unit]
Description=marshal-factory panel

[Service]
WorkingDirectory=/home/ada/.local/share/marshal-factory
ExecStart="/home/ada/.bun/bin/bun" "run" "start" "-H" "127.0.0.1" "-p" "3000"
Environment="PATH=/home/ada/.bun/bin:/usr/bin:/bin:/usr/sbin:/sbin"
Environment="HOME=/home/ada"
Environment="NODE_ENV=production"
Restart=always
RestartSec=10

[Install]
WantedBy=default.target
`,
  "a user unit that runs next start in the live checkout and restarts it",
);

// install-panel end to end, in a home of its own with a systemctl that records what it is asked.
const temp = realpathSync(mkdtempSync(join(tmpdir(), "panel-service-")));
try {
  const home = join(temp, "home");
  const live = stableRoot(home);
  const calls = join(temp, "calls");
  const bin = join(temp, "bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "systemctl"),
    `#!/bin/sh
shift
echo "$*" >> "$CALLS"
case "$1" in
  is-active|is-enabled) test -f "$CALLS.started" ;;
  enable|restart) touch "$CALLS.started" ;;
esac
`,
  );
  chmodSync(join(bin, "systemctl"), 0o755);
  // A live checkout with no panel build yet; its build only leaves a trace.
  mkdirSync(live, { recursive: true });
  writeFileSync(join(live, ".gitignore"), ".next/\n");
  writeFileSync(join(live, "package.json"), `${JSON.stringify({ name: "fixture", private: true, scripts: { build: 'mkdir -p .next && touch .next/BUILD_ID && echo build >> "$CALLS"' } })}\n`);
  for (const args of [["init", "-q"], ["add", "-A"], ["-c", "user.email=f@example.com", "-c", "user.name=f", "commit", "-q", "-m", "fixture"]]) execFileSync("git", args, { cwd: live, stdio: "pipe" });

  const install = () =>
    spawnSync("bun", [join(import.meta.dirname, "install-panel.ts")], {
      env: { ...process.env, HOME: home, CALLS: calls, PATH: `${bin}:${process.env.PATH}` },
      encoding: "utf8",
    });
  const recorded = () => readFileSync(calls, "utf8").split("\n").filter((l) => l && !l.startsWith("is-"));

  const first = install();
  assert.equal(first.status, 0, first.stderr);
  const unitPath = join(home, ".config/systemd/user", PANEL_UNIT);
  const unit = readFileSync(unitPath, "utf8");
  assert.match(unit, new RegExp(`^WorkingDirectory=${live}$`, "m"), "the panel runs from the live checkout, not the checkout the installer ran from");
  assert.match(unit, /^ExecStart=".*bun" "run" "start" "-H" "127\.0\.0\.1" "-p" "3000"$/m);
  assert.ok(existsSync(join(live, ".next/BUILD_ID")), "the live checkout has its own build");
  assert.deepEqual(recorded(), ["build", "daemon-reload", `enable --now ${PANEL_UNIT}`], "built before the unit first starts");

  const second = install();
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, new RegExp(`^unchanged ${PANEL_UNIT}`, "m"), second.stdout);
  assert.deepEqual(recorded(), ["build", "daemon-reload", `enable --now ${PANEL_UNIT}`], "a second run builds, reloads and starts nothing");

  // A changed unit, such as the hand-made one that served the development checkout, is replaced and restarted.
  writeFileSync(unitPath, unit.replace(live, "/home/ada/code/marshal-factory"));
  const third = install();
  assert.equal(third.status, 0, third.stderr);
  assert.equal(readFileSync(unitPath, "utf8"), unit);
  assert.deepEqual(recorded().slice(3), ["daemon-reload", `restart ${PANEL_UNIT}`], "the running panel moves to the live checkout");
} finally {
  rmSync(temp, { recursive: true, force: true });
}

console.log("runner service regressions passed");
