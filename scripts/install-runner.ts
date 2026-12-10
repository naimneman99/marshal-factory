import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { ensureLiveCheckout, linkSkill, stableRoot } from "../lib/factory-root";
import { LAUNCHD_LABEL, LAUNCHD_LOG, launchdPlist, lingerOn, servicePath, SYSTEMD_UNIT, systemdUnit, type ServiceSpec } from "../lib/runner-service";

// Installs the runner as a service, started at login and restarted when it exits: a launchd
// LaunchAgent on macOS, logging to ~/Library/Logs/marshal-factory/runner.log, and a systemd user
// unit on Linux, logging to the journal. Re-running with nothing changed leaves it alone.
// The runner runs from the live checkout at the stable root, cloned from this checkout when it is
// missing, so editing this checkout changes nothing that runs; scripts/rollout.ts moves it.
//   bun scripts/install-runner.ts [--uninstall] [--t3 <path to the t3 CLI>]

const source = join(import.meta.dirname, "..");
const root = stableRoot();
const which = (bin: string) => execFileSync("/usr/bin/which", [bin], { encoding: "utf8" }).trim();

/** Looked up only to install, so uninstalling works without the tools on PATH. */
function serviceSpec(): ServiceSpec {
  const tools = ["bun", "git"].map(which);
  // The runner must talk to the T3 its threads live in: the service at ~/.t3, whose launcher is
  // ~/.t3/bin/t3. T3CODE_CLI_PATH is not read: every session inside the T3 desktop app exports it
  // pointing at the desktop's own instance, so a rollout run from one would bind the runner there
  // and every factory thread would look gone. --t3 names another CLI on purpose.
  const flag = process.argv.indexOf("--t3");
  const t3 = (flag >= 0 ? process.argv[flag + 1] : undefined) ?? [join(homedir(), ".t3/bin/t3")].find(existsSync) ?? which("t3");
  console.log(`t3        ${t3}`);
  return { bun: tools[0]!, root, path: servicePath(tools.map(dirname)), home: homedir(), t3 };
}

/** Writes the service file when it differs; true when it changed. */
function write(path: string, content: string) {
  mkdirSync(dirname(path), { recursive: true });
  const changed = !existsSync(path) || readFileSync(path, "utf8") !== content;
  if (changed) writeFileSync(path, content);
  return changed;
}

function launchd() {
  const plistPath = join(homedir(), "Library/LaunchAgents", `${LAUNCHD_LABEL}.plist`);
  const domain = `gui/${userInfo().uid}`;
  const launchctl = (...args: string[]) => execFileSync("/bin/launchctl", args, { encoding: "utf8", stdio: "pipe" });
  const loaded = () => {
    try {
      launchctl("print", `${domain}/${LAUNCHD_LABEL}`);
      return true;
    } catch {
      return false;
    }
  };
  return {
    uninstall() {
      if (loaded()) launchctl("bootout", `${domain}/${LAUNCHD_LABEL}`);
      return `unloaded  ${LAUNCHD_LABEL}; ${plistPath} left in place`;
    },
    install() {
      mkdirSync(dirname(LAUNCHD_LOG), { recursive: true });
      const changed = write(plistPath, launchdPlist(serviceSpec()));
      if (changed && loaded()) {
        launchctl("bootout", `${domain}/${LAUNCHD_LABEL}`);
        // bootout returns before the old process is gone; bootstrap fails until it is.
        for (let i = 0; i < 50 && loaded(); i++) execFileSync("/bin/sleep", ["0.2"]);
      }
      const wasLoaded = loaded();
      if (changed || !wasLoaded) launchctl("bootstrap", domain, plistPath);
      return `${changed ? "installed" : wasLoaded ? "unchanged" : "loaded"} ${LAUNCHD_LABEL}; log ${LAUNCHD_LOG}`;
    },
  };
}

function lingering(user: string) {
  try {
    return lingerOn(execFileSync("loginctl", ["show-user", user, "-p", "Linger"], { encoding: "utf8", stdio: "pipe" }));
  } catch {
    return false;
  }
}

function systemd() {
  const unitPath = join(homedir(), ".config/systemd/user", SYSTEMD_UNIT);
  const systemctl = (...args: string[]) => execFileSync("systemctl", ["--user", ...args], { encoding: "utf8", stdio: "pipe" });
  const is = (state: "active" | "enabled") => {
    try {
      systemctl(`is-${state}`, "--quiet", SYSTEMD_UNIT);
      return true;
    } catch {
      return false;
    }
  };
  return {
    uninstall() {
      if (existsSync(unitPath)) systemctl("disable", "--now", SYSTEMD_UNIT);
      return `stopped  ${SYSTEMD_UNIT}; ${unitPath} left in place`;
    },
    install() {
      const changed = write(unitPath, systemdUnit(serviceSpec()));
      if (changed) systemctl("daemon-reload");
      const active = is("active");
      const enabled = is("enabled");
      if (changed && active) systemctl("restart", SYSTEMD_UNIT);
      if (!active || !enabled) systemctl("enable", "--now", SYSTEMD_UNIT);
      const user = userInfo().username;
      const status = `${changed ? "installed" : active && enabled ? "unchanged" : "started"} ${SYSTEMD_UNIT}; log journalctl --user -u ${SYSTEMD_UNIT} -f`;
      return lingering(user) ? status : `${status}\nLinger is off, so the runner stops at logout and waits for a login after boot. Run: loginctl enable-linger ${user}`;
    },
  };
}

const service = process.platform === "linux" ? systemd() : launchd();
if (process.argv.includes("--uninstall")) console.log(service.uninstall());
else {
  // Target repos' committed hooks reach the factory through the stable root, the checkout the runner runs from.
  const live = ensureLiveCheckout(source);
  console.log(`${live.padEnd(9)} ${root}${live === "unchanged" ? "" : `, cloned from ${source}`}`);
  // The issue-writing skill, for the interactive sessions that file the factory's issues.
  const skill = linkSkill("factory-issue");
  const skillPath = join(homedir(), ".claude/skills/factory-issue");
  console.log(skill === "kept" ? `kept      ${skillPath}: not a link, so it is left alone; remove it to use the factory's skill` : `${skill.padEnd(9)} ${skillPath}`);
  console.log(service.install());
}
