import assert from "node:assert/strict";
import { allowRequest, exitCode, resultLine, smokeKeys } from "./smoke";

// The smoke run's read-only rule, which smoke files a rollout's diff selects, and how outcomes map to exit codes.

const panel = "http://127.0.0.1:3000";

// Reads pass; of the rest only sign-in and the sealed-query fetches do.
assert.ok(allowRequest("GET", `${panel}/`, panel), "a page load");
assert.ok(allowRequest("GET", `${panel}/api/jobs/INS-1/review`, panel), "an API read");
assert.ok(allowRequest("GET", "https://cdn.example/font.woff2", panel), "a read from another origin");
assert.ok(allowRequest("POST", `${panel}/api/auth/get-session`, panel), "the auth client");
assert.ok(allowRequest("POST", `${panel}/api/live/jobs`, panel), "a sealed-query fetch");
assert.ok(allowRequest("POST", `${panel}/api/live/jobs?x=1`, panel), "a sealed-query fetch with a query string");

// A server action is a POST to the page URL; it is the write this rule exists to stop.
assert.ok(!allowRequest("POST", `${panel}/`, panel), "a server action on Jobs");
assert.ok(!allowRequest("POST", `${panel}/settings`, panel), "a server action on Settings");
assert.ok(!allowRequest("POST", `${panel}/api/jobs/INS-1/merge-target`, panel), "a write API");
assert.ok(!allowRequest("PUT", `${panel}/api/jobs/INS-1/review`, panel), "a PUT");
assert.ok(allowRequest("DELETE", `${panel}/api/live/jobs`, panel), "any method under /api/live is the sealed-query fetch");
assert.ok(!allowRequest("POST", `${panel}/api/authx`, panel), "a prefix only matches at a path boundary");
assert.ok(!allowRequest("POST", `${panel}/api/livestock`, panel), "a prefix only matches at a path boundary");
assert.ok(!allowRequest("POST", `${panel}/x/api/auth/sign-in`, panel), "the prefix is anchored at the root");
assert.ok(!allowRequest("POST", "http://127.0.0.1:4000/api/auth/sign-in", panel), "another origin's auth path is not the panel's");

// A rollout runs the smoke files its diff added or changed, never a deleted one or a non-check.
const present = new Set(["smoke/INS-107.ts", "smoke/INS-200.ts", "smoke/BLOCK.ts"]);
const exists = (path: string) => present.has(path);
assert.deepEqual(
  smokeKeys(["lib/a.ts", "smoke/INS-107.ts", "smoke/INS-200.ts", "smoke/INS-300.ts", "smoke/README.md", "smoke/sub/INS-1.ts", "smoke/BLOCK.ts", "scripts/smoke.ts"], exists),
  ["INS-107", "INS-200"],
  "added or changed issue-key files only; INS-300 was deleted",
);
assert.deepEqual(smokeKeys([], exists), [], "an empty diff selects nothing");
assert.deepEqual(smokeKeys(["smoke/INS-107.ts", "smoke/INS-107.ts"], exists), ["INS-107"], "a key runs once");

// Result lines and exit codes.
assert.equal(resultLine({ key: "INS-107", ok: true }), "smoke:INS-107 passed");
assert.equal(resultLine({ key: "INS-9", ok: false, reason: "write blocked POST http://127.0.0.1:3000/" }), "smoke:INS-9 failed write blocked POST http://127.0.0.1:3000/");
assert.equal(exitCode({ kind: "ran", results: [] }), 0, "nothing to run");
assert.equal(exitCode({ kind: "ran", results: [{ key: "A-1", ok: true }, { key: "A-2", ok: true }] }), 0, "all passed");
assert.equal(exitCode({ kind: "ran", results: [{ key: "A-1", ok: true }, { key: "A-2", ok: false, reason: "boom" }] }), 1, "one failed");
assert.equal(exitCode({ kind: "session", message: "smoke: session expired, run bun scripts/smoke-login.ts" }), 2, "an expired session counts no check as failed");

console.log("smoke regressions passed");
