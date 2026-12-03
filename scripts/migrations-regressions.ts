import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { z } from "zod";

// Migrations are generated last and regenerated on a conflict, never merged or renumbered by hand
// (playbooks/factory.md). This holds the result to what drizzle-kit would have written: one journal
// entry per number in order, each with its SQL and a snapshot chained to the one before, and a
// schema with nothing left to generate.

const root = join(import.meta.dirname, "..");
const dir = join(root, "drizzle");
const journal = z
  .object({ entries: z.array(z.object({ idx: z.number(), tag: z.string() })) })
  .parse(JSON.parse(readFileSync(join(dir, "meta/_journal.json"), "utf8"))).entries;
const snapshot = z.object({ id: z.string(), prevId: z.string() });

let prev: string | undefined;
journal.forEach(({ idx, tag }, i) => {
  assert.equal(idx, i, `journal entry ${tag} is number ${i}; two branches' migrations were merged by hand instead of regenerated`);
  const number = String(i).padStart(4, "0");
  assert.ok(tag.startsWith(`${number}_`), `${tag} is numbered ${number}`);
  assert.ok(existsSync(join(dir, `${tag}.sql`)), `${tag}.sql exists`);
  const snap = snapshot.parse(JSON.parse(readFileSync(join(dir, `meta/${number}_snapshot.json`), "utf8")));
  if (prev) assert.equal(snap.prevId, prev, `${number}_snapshot.json follows the snapshot before it`);
  prev = snap.id;
});
assert.deepEqual(
  readdirSync(dir).filter((f) => f.endsWith(".sql")).map((f) => f.slice(0, -4)).sort(),
  journal.map((e) => e.tag),
  "every migration file has its journal entry and nothing else is in drizzle/",
);
assert.deepEqual(
  readdirSync(join(dir, "meta")).filter((f) => f.endsWith("_snapshot.json")).sort(),
  journal.map((_, i) => `${String(i).padStart(4, "0")}_snapshot.json`),
  "one snapshot per migration",
);

// The schema has nothing left to generate: drizzle-kit, run on a copy, writes no new migration.
const copy = mkdtempSync(join(tmpdir(), "migrations-"));
try {
  cpSync(dir, copy, { recursive: true });
  // drizzle-kit reads --out as relative to the cwd, and exits 0 even when it fails, so only its answer counts.
  const output = execFileSync(
    join(root, "node_modules/.bin/drizzle-kit"),
    ["generate", "--dialect", "postgresql", "--schema", "./db/schema.ts", "--out", relative(root, copy), "--name", "unexpected"],
    { cwd: root, encoding: "utf8", stdio: "pipe" },
  );
  assert.match(output, /No schema changes, nothing to migrate/, `db/schema.ts has changes no migration covers; run \`bun run db:generate\` as the last step:\n${output}`);
} finally {
  rmSync(copy, { recursive: true, force: true });
}

console.log(`migrations regressions passed: ${journal.length} migrations`);
