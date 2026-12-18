import assert from "node:assert/strict";
import { smokeCommenter } from "../lib/sources/linear";
import { allowRequest, exitCode, NO_SESSION, resultLine, revertCommand, rolloutSmokeKeys, SESSION_EXPIRED, smokeComment, smokeKeys, smokeStepPasses } from "./smoke";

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

// The rollout's Smoke step: no recorded rollout runs nothing, rather than every check.
assert.deepEqual(rolloutSmokeKeys(null, exists), [], "no earlier rollout to compare with");
assert.deepEqual(rolloutSmokeKeys(["smoke/INS-107.ts", "lib/a.ts", "smoke/INS-300.ts"], exists), ["INS-107"], "the diff since the last rollout");

// Each result comments on its own key's issue, once per rolled-out commit, with the result line.
const failed = { key: "INS-9", ok: false as const, reason: "boom" };
assert.deepEqual(smokeComment(failed), { issue: "INS-9", body: "smoke:INS-9 failed boom" });
assert.deepEqual(smokeComment({ key: "INS-107", ok: true }), { issue: "INS-107", body: "smoke:INS-107 passed" });
const sent: { id: string; issueId: string; body: string }[] = [];
const post = smokeCommenter("key", {
  fetch: async (_url, init) => {
    sent.push((JSON.parse(String(init?.body)) as { variables: { input: { id: string; issueId: string; body: string } } }).variables.input);
    return Response.json({ data: { commentCreate: { success: true } } });
  },
});
await post("INS-9", "abc", "smoke:INS-9 failed boom");
await post("INS-9", "abc", "smoke:INS-9 failed boom");
await post("INS-9", "def", "smoke:INS-9 failed boom");
assert.deepEqual(sent.map(({ issueId, body }) => [issueId, body]), Array(3).fill(["INS-9", "smoke:INS-9 failed boom"]), "on the key's issue, with the result line");
assert.equal(sent[0]!.id, sent[1]!.id, "a rerun on the same commit posts the same comment id, which Linear refuses twice");
assert.notEqual(sent[0]!.id, sent[2]!.id, "a later rollout comments again");

// The revert it suggests: -m 1 for a merge commit; a squash merge has one parent and takes none.
assert.equal(revertCommand("abc123", 2), "git revert -m 1 abc123");
assert.equal(revertCommand("abc123", 1), "git revert abc123");

// The step fails only on a failed check; a missing or expired session prints the hint and passes.
assert.ok(smokeStepPasses({ kind: "ran", results: [] }));
assert.ok(smokeStepPasses({ kind: "ran", results: [{ key: "A-1", ok: true }] }));
assert.ok(!smokeStepPasses({ kind: "ran", results: [{ key: "A-1", ok: true }, failed] }));
assert.ok(smokeStepPasses({ kind: "session", message: NO_SESSION }));
assert.ok(smokeStepPasses({ kind: "session", message: SESSION_EXPIRED }));

console.log("smoke regressions passed");
