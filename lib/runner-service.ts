import { homedir } from "node:os";
import { join } from "node:path";

// How the runner runs as a service: a launchd LaunchAgent on macOS, logging to a file, and a
// systemd user unit on Linux, logging to the journal. scripts/install-runner.ts installs it and
// scripts/rollout.ts reads its log after a restart.

export const LAUNCHD_LABEL = "com.marshal-factory.runner";
export const LAUNCHD_LOG = join(homedir(), "Library/Logs/marshal-factory/runner.log");
export const SYSTEMD_UNIT = "marshal-factory-runner.service";

/** What both service files carry: the binaries, the checkout and the environment the runner starts with. */
export type ServiceSpec = { bun: string; root: string; path: string; home: string; t3: string };

/** A service manager starts with a bare PATH, so carry the directories of every tool the runner calls. */
export const servicePath = (toolDirs: readonly string[]) => [...new Set([...toolDirs, "/usr/bin", "/bin", "/usr/sbin", "/sbin"])].join(":");

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export const launchdPlist = ({ bun, root, path, home, t3 }: ServiceSpec, log = LAUNCHD_LOG) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array><string>${xml(bun)}</string><string>${xml(join(root, "runner/index.ts"))}</string></array>
  <key>WorkingDirectory</key><string>${xml(root)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>${xml(path)}</string>
    <key>HOME</key><string>${xml(home)}</string>
    <key>T3CODE_CLI_PATH</key><string>${xml(t3)}</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>${xml(log)}</string>
  <key>StandardErrorPath</key><string>${xml(log)}</string>
</dict>
</plist>
`;

/** systemd reads % as a specifier everywhere. */
const specifiers = (s: string) => s.replace(/%/g, "%%");
/** Environment= and ExecStart= split on spaces and unquote, reading backslashes as escapes. */
const quoted = (s: string) => `"${specifiers(s.replace(/\\/g, "\\\\").replace(/"/g, '\\"'))}"`;
/** ExecStart also expands $VAR, which Environment= does not. */
const arg = (s: string) => quoted(s).replace(/\$/g, "$$$$");

/**
 * Restart=always with RestartSec=10 matches launchd's KeepAlive and ThrottleInterval. Output goes to
 * the journal, so the runner's JSON lines read back with `journalctl --user -u ... -o cat`.
 */
export const systemdUnit = ({ bun, root, path, home, t3 }: ServiceSpec) => `[Unit]
Description=marshal-factory runner

[Service]
WorkingDirectory=${specifiers(root)}
ExecStart=${arg(bun)} ${arg(join(root, "runner/index.ts"))}
Environment=${quoted(`PATH=${path}`)}
Environment=${quoted(`HOME=${home}`)}
Environment=${quoted(`T3CODE_CLI_PATH=${t3}`)}
Restart=always
RestartSec=10

[Install]
WantedBy=default.target
`;

/** From `loginctl show-user <user> -p Linger`; without linger the user's units stop at logout and wait for a login after boot. */
export const lingerOn = (output: string) => /^Linger=yes$/m.test(output);

/** The journal's arguments for the runner's lines since a moment, as bare messages: one JSON event per line. */
export const journalArgs = (since: Date) => ["--user", "-u", SYSTEMD_UNIT, "-o", "cat", "--no-pager", "--since", `@${Math.floor(since.getTime() / 1000)}`];
