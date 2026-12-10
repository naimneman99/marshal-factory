import "./test-guard";
import assert from "node:assert/strict";
import { checkRefusal, checkState, startupVerdict, touchedInputs } from "../lib/rollout";

const line = (event: string, detail: Record<string, unknown> = {}) => JSON.stringify({ at: `2026-10-29T21:00:0${event.length % 10}Z`, event, ...detail });
const okTick = line("tick", { result: { outbox: { delivered: 0 }, pullRequests: { conflicts: [], errors: [] } } });

assert.deepEqual(startupVerdict([]), { state: "waiting" }, "nothing logged yet");
assert.deepEqual(startupVerdict([okTick]), { state: "waiting" }, "a tick of the old process before the restart does not count");
assert.deepEqual(startupVerdict([line("start"), line("reconcile", { result: {} })]), { state: "waiting" }, "the startup reconcile alone is not a tick");
assert.equal(startupVerdict([line("stop"), line("start"), "not json", line("reconcile", { result: {} }), okTick]).state, "clean", "the first tick after start, with errors arrays inside steps, is clean");

const failedStep = startupVerdict([line("start"), line("tick", { result: { claimed: { error: "Linear is down" }, outbox: {} } })]);
assert.equal(failedStep.state, "failed", "a tick whose step returned an error is not clean");
assert.match(failedStep.state === "failed" ? failedStep.why : "", /failed in claimed/);
assert.equal(startupVerdict([line("start"), line("reconcile", { result: { cleaned: { error: "git" } } }), okTick]).state, "failed", "nor is one after a failed reconcile step");
assert.equal(startupVerdict([line("start"), line("registry:error", { error: "db" }), okTick]).state, "failed", "a step that threw fails it");
assert.equal(startupVerdict([line("start"), line("unhandledRejection", { error: "x" })]).state, "failed");
assert.equal(startupVerdict([line("start"), line("start")]).state, "failed", "a second start is a crash loop");

assert.deepEqual(touchedInputs(["lib/ingest.ts", "README.md", "lib/notify.ts"], ["functions/ingest/index.ts", "lib/ingest.ts"]), ["lib/ingest.ts"], "only the bundle's own inputs count");
assert.deepEqual(touchedInputs(["bun.lock"], ["lib/ingest.ts", "node_modules/pg/esm/index.mjs"]), ["bun.lock"], "a dependency counts through the lockfile");
assert.deepEqual(touchedInputs(["bun.lock"], ["lib/ingest.ts"]), [], "but not for a bundle without dependencies");

// The factory-checks gate, from a check-runs response for the commit rollout is about to pull.
const SHA = "0123456789abcdef0123456789abcdef01234567";
const run = (name: string, status: string, conclusion: string | null) => ({ name, status, conclusion, html_url: `https://github.com/o/r/runs/${name}` });
const runs = (...checkRuns: ReturnType<typeof run>[]) => ({ total_count: checkRuns.length, check_runs: checkRuns });

const passed = checkState(runs(run("factory-checks", "completed", "success"), run("Vercel", "completed", "failure")));
assert.deepEqual(passed, { state: "passed" }, "a passed factory-checks run passes, whatever other checks say");
assert.equal(checkRefusal(SHA, passed), null, "and lets the rollout go on");

const failed = checkState(runs(run("factory-checks", "completed", "failure")));
assert.equal(failed.state, "failed", "a failed run fails");
assert.match(checkRefusal(SHA, failed) ?? "", /0123456.*factory-checks.*failure.*https:\/\/github\.com\/o\/r\/runs\/factory-checks/, "the refusal names the commit, the check, its conclusion and the run");
assert.equal(checkState(runs(run("factory-checks", "completed", "cancelled"))).state, "failed", "a cancelled run is no witness");

const pending = checkState(runs(run("factory-checks", "in_progress", null)));
assert.equal(pending.state, "pending", "a run still going is pending");
assert.match(checkRefusal(SHA, pending) ?? "", /0123456.*factory-checks.*in_progress/, "the refusal names the commit and that the run is still going");

const absent = checkState(runs(run("lint", "completed", "success")));
assert.deepEqual(absent, { state: "absent" }, "a commit without a factory-checks run has no witness");
assert.match(checkRefusal(SHA, absent) ?? "", /0123456.*no factory-checks run/, "the refusal names the commit and that no run exists");
assert.deepEqual(checkState(runs()), { state: "absent" }, "nor does one without any check run");

console.log("rollout regressions passed");
