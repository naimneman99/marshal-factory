import "./test-guard";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const { newestMigration, unknownMigrations, versionGate } = await import("../lib/version");
const { appliedMigrations, runnerVersion } = await import("../runner/heartbeat");

const journal = { version: "7", dialect: "postgresql", entries: [{ idx: 0, when: 100, tag: "0000_a" }, { idx: 2, when: 300, tag: "0002_c" }, { idx: 1, when: 200, tag: "0001_b" }] };
assert.deepEqual(newestMigration(journal), { tag: "0002_c", at: 300 }, "the newest entry by when, whatever the order");
assert.equal(newestMigration({ entries: [] }), null, "an empty journal has none");
assert.throws(() => newestMigration({}), "a journal without entries is not read as empty");

assert.equal(unknownMigrations([100, 200, 300], 300), 0, "the same migrations");
assert.equal(unknownMigrations([100, 200], 300), 0, "a checkout ahead of its database is not behind; migrating is the rollout's job");
assert.equal(unknownMigrations([100, 200, 300, 400, 500], 300), 2, "each migration newer than the checkout's newest counts");
assert.equal(unknownMigrations([100], null), 1, "with no journal entries every applied one is unknown");

const events: { event: string; detail?: Record<string, unknown> }[] = [];
let applied = [100, 200, 300];
const gate = versionGate({ commit: "abc", migration: { tag: "0002_c", at: 300 }, applied: async () => applied, log: (event, detail) => events.push({ event, detail }) });
assert.deepEqual(await gate.check(), { behind: 0 });
assert.equal(gate.behind(), false);
assert.equal(events.length, 0, "a current runner logs nothing");
applied = [...applied, 400];
await gate.check();
await gate.check();
assert.equal(gate.behind(), true, "a migration this checkout lacks holds new work");
assert.deepEqual(events, [{ event: "version:behind", detail: { behind: 1, commit: "abc", migration: "0002_c" } }], "logged once, not on every tick");
assert.deepEqual(gate.report(), { commit: "abc", migration: "0002_c", behind: 1 }, "the heartbeat reports it");
applied = [...applied, 500];
await gate.check();
assert.deepEqual(events.map((e) => [e.event, e.detail!.behind]), [["version:behind", 1], ["version:behind", 2]], "a further migration is a change, logged again");
applied = [100, 200, 300];
await gate.check();
assert.deepEqual(events.at(-1)!.event, "version:current", "back to none is logged once");
assert.equal(gate.behind(), false);

const failing = versionGate({ commit: "abc", migration: null, applied: async () => Promise.reject(new Error("db down")), log: () => {} });
await assert.rejects(failing.check(), /db down/, "a failed read throws for the tick to report");
assert.equal(failing.behind(), false, "and changes nothing");

// The regression database was migrated from this checkout, so the runner is current against it.
const local = newestMigration(JSON.parse(readFileSync(join(import.meta.dirname, "../drizzle/meta/_journal.json"), "utf8")));
const rows = await appliedMigrations();
assert.ok(rows.length > 0, "drizzle's migrations table is read");
assert.equal(unknownMigrations(rows, local!.at), 0, "a checkout migrated with its own journal is not behind");
const runner = await runnerVersion(() => {});
assert.deepEqual(await runner.check(), { behind: 0 });
assert.equal(runner.report().migration, local!.tag, "the runner reports its checkout's newest migration");
assert.match(runner.report().commit, /^[0-9a-f]{40}$/, "and its commit");

console.log("version regressions passed");
process.exit(0);
