/**
 * The digest the runner would store now (lib/digest.ts), printed as JSON; writes nothing.
 *
 *   bun scripts/digest.ts --dry
 *
 * Reads the jobs table through DATABASE_URL (.env.local) and Linear through the runner's config.
 */
import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { CONFIG_PATH } from "../lib/config";

const { values } = parseArgs({ options: { dry: { type: "boolean" } } });
if (!values.dry) {
  console.error("usage: bun scripts/digest.ts --dry   (the runner's digest step writes the rows)");
  process.exit(2);
}
if (existsSync(".env.local")) process.loadEnvFile(".env.local");
const missing = [!process.env.DATABASE_URL && "DATABASE_URL (set it or add .env.local)", !existsSync(CONFIG_PATH) && `the runner config at ${CONFIG_PATH}`].filter(Boolean);
if (missing.length) {
  console.error(`digest needs ${missing.join(" and ")}`);
  process.exit(1);
}

const { gatherDigest } = await import("../runner/digest");
const { db } = await import("../db/client");
try {
  console.log(JSON.stringify((await gatherDigest(new Date())).facts, null, 2));
} finally {
  await db.$client.end();
}
