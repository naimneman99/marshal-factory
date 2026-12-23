import { spawn } from "node:child_process";
import { join } from "node:path";

// The regression suites that pass with no database, for factory-verify's `test` check
// (.factory/setup.json). `bun run test:regressions` still runs all of them on a Neon test branch.
//
// A suite belongs here only once it passes when run with DATABASE_URL and DATABASE_URL_UNPOOLED
// unset. Every other *-regressions.ts suite needs DATABASE_URL: it imports scripts/test-guard.ts,
// which refuses to run unless the harness set it to a test branch.
const DB_FREE = [
  "context-pack-regressions.ts",
  "error-detail-regressions.ts",
  "feed-recovery-regressions.ts",
  "github-source-regressions.ts",
  "heartbeat-activity-regressions.ts",
  "job-files-regressions.ts",
  "live-feeds-regressions.ts",
  "local-browser-regressions.ts",
  "migrations-regressions.ts",
  "playbook-anchors-regressions.ts",
  "preview-panel-regressions.ts",
  "settle-pooled-regressions.ts",
  "smoke-regressions.ts",
  "queue-regressions.ts",
  "tick-timer-regressions.ts",
];

const env = { ...process.env };
delete env.DATABASE_URL;
delete env.DATABASE_URL_UNPOOLED;

const failed: string[] = [];
for (const script of DB_FREE) {
  console.log(`\n== ${script}`);
  // --no-env-file: a developer's .env must not hand a suite a database it is meant to run without.
  const code = await new Promise<number>((resolve) => {
    const child = spawn("bun", ["--no-env-file", join(import.meta.dirname, script)], { env, stdio: "inherit" });
    child.on("close", (c) => resolve(c ?? 1));
  });
  if (code !== 0) failed.push(script);
}
console.log(failed.length ? `\nFAILED: ${failed.join(", ")}` : `\nall ${DB_FREE.length} database-free regression scripts passed`);
process.exit(failed.length ? 1 : 0);
