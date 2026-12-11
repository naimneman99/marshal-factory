import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

// How the runner runs as a service: a launchd LaunchAgent on macOS, logging to a file, and a
// systemd user unit on Linux, logging to the journal. scripts/install-runner.ts installs it and
// scripts/rollout.ts reads its log after a restart. A machine that serves the panel itself runs it
// as a systemd user unit too, installed by scripts/install-panel.ts and rebuilt by rollout.

export const LAUNCHD_LABEL = "com.marshal-factory.runner";
export const LAUNCHD_LOG = join(homedir(), "Library/Logs/marshal-factory/runner.log");
export const SYSTEMD_UNIT = "marshal-factory-runner.service";
export const PANEL_UNIT = "marshal-factory-panel.service";
/** Where the panel listens; `tailscale serve` fronts this port. */
const PANEL_PORT = "3000";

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

/** The panel's unit: `next start` on loopback in the checkout, with the build and .env.local found there. */
export const panelUnit = ({ bun, root, path, home }: Omit<ServiceSpec, "t3">) => `[Unit]
Description=marshal-factory panel

[Service]
WorkingDirectory=${specifiers(root)}
ExecStart=${[bun, "run", "start", "-H", "127.0.0.1", "-p", PANEL_PORT].map(arg).join(" ")}
Environment=${quoted(`PATH=${path}`)}
Environment=${quoted(`HOME=${home}`)}
Environment="NODE_ENV=production"
Restart=always
RestartSec=10

[Install]
WantedBy=default.target
`;

/** Writes a service file when it differs; true when it changed. */
export function writeChanged(path: string, content: string) {
  mkdirSync(dirname(path), { recursive: true });
  const changed = !existsSync(path) || readFileSync(path, "utf8") !== content;
  if (changed) writeFileSync(path, content);
  return changed;
}

/**
 * A systemd user unit: install writes it, reloads and restarts it when it changed, and enables and
 * starts it when it is not, so re-running with nothing changed leaves it alone.
 */
export function userUnit(name: string) {
  const path = join(homedir(), ".config/systemd/user", name);
  const systemctl = (...args: string[]) => execFileSync("systemctl", ["--user", ...args], { encoding: "utf8", stdio: "pipe" });
  const is = (state: "active" | "enabled") => {
    try {
      systemctl(`is-${state}`, "--quiet", name);
      return true;
    } catch {
      return false;
    }
  };
  return {
    path,
    uninstall() {
      if (existsSync(path)) systemctl("disable", "--now", name);
      return `stopped  ${name}; ${path} left in place`;
    },
    install(content: string) {
      const changed = writeChanged(path, content);
      if (changed) systemctl("daemon-reload");
      const active = is("active");
      const enabled = is("enabled");
      if (changed && active) systemctl("restart", name);
      if (!active || !enabled) systemctl("enable", "--now", name);
      return `${changed ? "installed" : active && enabled ? "unchanged" : "started"} ${name}`;
    },
  };
}

/** From `loginctl show-user <user> -p Linger`; without linger the user's units stop at logout and wait for a login after boot. */
export const lingerOn = (output: string) => /^Linger=yes$/m.test(output);

/** The journal's arguments for the runner's lines since a moment, as bare messages: one JSON event per line. */
export const journalArgs = (since: Date) => ["--user", "-u", SYSTEMD_UNIT, "-o", "cat", "--no-pager", "--since", `@${Math.floor(since.getTime() / 1000)}`];
