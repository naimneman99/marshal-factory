import { spawn } from "node:child_process";
import { join } from "node:path";
import { loadEnvConfig } from "@next/env";

// `next build` for factory-verify's `build` check (.factory/setup.json), in a checkout that has no
// app secrets. Collecting page data evaluates modules that construct clients at import time, and
// those reject a missing or malformed value. Each placeholder below is used only when the variable is
// unset, so a real env always wins; none of them reaches a live service during the build.
const PLACEHOLDERS: Record<string, string> = {
  // lib/auth/server.ts: createNeonAuth requires a cookie secret of at least 32 characters.
  NEON_AUTH_COOKIE_SECRET: "build-check-placeholder-cookie-secret",
  // db/client.ts and lib/live-queries.ts parse it when the pool and Realtime client are built.
  DATABASE_URL: "postgresql://build:check@db.invalid/neondb?sslmode=require",
  // lib/live-queries.ts: createRealtime parses it as `nrt_live_1` + base64url of 32 bytes.
  NEON_REALTIME_SECRET: `nrt_live_1${Buffer.alloc(32).toString("base64url")}`,
};

const root = join(import.meta.dirname, "..");
// Load the .env files first, as `next build` would, so a value from them also beats a placeholder.
loadEnvConfig(root, false);
const env = { ...process.env };
for (const [name, value] of Object.entries(PLACEHOLDERS)) env[name] ||= value;

const child = spawn(join(root, "node_modules/.bin/next"), ["build"], { cwd: root, env, stdio: "inherit" });
child.on("close", (code) => process.exit(code ?? 1));
