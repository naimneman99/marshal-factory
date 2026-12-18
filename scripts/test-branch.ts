import { readdirSync } from "node:fs";
import { join } from "node:path";
import { createNeonBranch, spawnInherit } from "../lib/neon-branch";

const scriptsDir = import.meta.dirname;
const only = process.argv.slice(2);
const scripts = readdirSync(scriptsDir)
  .filter((f) => f.endsWith("-regressions.ts") && (only.length === 0 || only.some((name) => f.startsWith(name))))
  .sort();
if (scripts.length === 0) throw new Error(`no regression script matches ${only.join(", ")}`);

const branch = await createNeonBranch("test-regressions");
const env = { ...process.env, ...branch.env };
const failed: string[] = [];
try {
  for (const script of scripts) {
    console.log(`\n== ${script}`);
    if ((await spawnInherit("bun", [join("scripts", script)], env)) !== 0) failed.push(script);
  }
} finally {
  await branch.remove();
}
console.log(failed.length ? `\nFAILED: ${failed.join(", ")}` : `\nall ${scripts.length} regression scripts passed`);
process.exit(failed.length ? 1 : 0);
