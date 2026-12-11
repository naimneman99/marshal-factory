import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { ensureLiveCheckout, stableRoot } from "../lib/factory-root";
import { PANEL_UNIT, panelUnit, servicePath, userUnit } from "../lib/runner-service";

// Installs the panel as the systemd user unit marshal-factory-panel.service, for a Linux machine
// that serves the panel: `next start` on 127.0.0.1:3000, started at login and restarted when it
// exits. It runs from the live checkout at the stable root, cloned from this checkout when it is
// missing, with that checkout's own .env.local and .next build, so editing this checkout changes
// nothing that runs. scripts/rollout.ts rebuilds and restarts it. Re-running with nothing changed
// leaves it alone.
//   bun scripts/install-panel.ts

if (process.platform !== "linux") {
  console.error("The panel runs as a systemd user unit, so only on Linux; on macOS run bun run build && bun run start in the live checkout (README step 9).");
  process.exit(1);
}

const source = join(import.meta.dirname, "..");
const root = stableRoot();
const live = ensureLiveCheckout(source);
console.log(`${live.padEnd(9)} ${root}${live === "unchanged" ? "" : `, cloned from ${source}`}`);
// next start refuses to start without a build, and a new clone has none.
if (!existsSync(join(root, ".next/BUILD_ID"))) {
  console.log(`building  the panel in ${root}`);
  execFileSync("bun", ["run", "build"], { cwd: root, stdio: "inherit" });
}
const bun = execFileSync("/usr/bin/which", ["bun"], { encoding: "utf8" }).trim();
console.log(`${userUnit(PANEL_UNIT).install(panelUnit({ bun, root, path: servicePath([dirname(bun)]), home: homedir() }))}; log journalctl --user -u ${PANEL_UNIT} -f`);
