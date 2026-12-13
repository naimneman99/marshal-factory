import "./test-guard";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkOutDetached, ensureLiveCheckout, fetchRef, stableRoot } from "../lib/factory-root";
import { checkRefusal, checkState, startupVerdict, touchedInputs } from "../lib/rollout";
import { runnerVersion } from "../runner/heartbeat";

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

const passed = checkState(runs(run("factory-checks", "completed", "success"), run("build", "completed", "failure")));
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

// The live checkout: a clone at the stable root that nobody edits, moved from one ref to the next.
const temp = realpathSync(mkdtempSync(join(tmpdir(), "rollout-")));
const git = (cwd: string, ...gitArgs: string[]) => execFileSync("git", gitArgs, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
const put = (path: string, text: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};
try {
  const origin = join(temp, "origin.git");
  git(temp, "init", "-q", "--bare", "-b", "main", origin);
  const dev = join(temp, "dev");
  git(temp, "clone", "-q", origin, dev);
  git(dev, "config", "user.email", "factory@example.com");
  git(dev, "config", "user.name", "factory");
  put(join(dev, ".gitignore"), "node_modules/\n.env*\n");
  put(join(dev, "package.json"), '{ "name": "fixture", "private": true }\n');
  mkdirSync(join(dev, "drizzle/meta"), { recursive: true });
  copyFileSync(join(import.meta.dirname, "../drizzle/meta/_journal.json"), join(dev, "drizzle/meta/_journal.json"));
  const commit = (version: string) => {
    put(join(dev, "hooks/report.ts"), `console.log("${version}");\n`);
    git(dev, "add", "-A");
    git(dev, "commit", "-q", "-m", version);
    git(dev, "tag", version);
    return git(dev, "rev-parse", "HEAD");
  };
  commit("v0.1.0");
  const v2 = commit("v0.2.0");
  const v3 = commit("v0.3.0");
  git(dev, "push", "-q", "origin", "main", "--tags");
  put(join(dev, ".env.local"), "DATABASE_URL=postgres://dev\n");
  put(join(dev, ".neon"), '{"projectId":"p-dev"}\n');

  // A machine set up before: the stable root is a link to the development checkout.
  const home = join(temp, "home");
  const live = stableRoot(home);
  mkdirSync(dirname(live), { recursive: true });
  symlinkSync(dev, live);
  assert.equal(ensureLiveCheckout(dev, home), "replaced", "a link to a checkout is replaced by a clone");
  assert.ok(!lstatSync(live).isSymbolicLink(), "the stable root is a directory of its own");
  assert.equal(git(live, "rev-parse", "HEAD"), v3, "at the commit the development checkout had, so nothing changes yet");
  assert.equal(git(live, "remote", "get-url", "origin"), origin, "it fetches from the development checkout's origin");
  assert.equal(readFileSync(join(live, ".env.local"), "utf8"), "DATABASE_URL=postgres://dev\n", "it gets the checkout's .env.local");
  assert.equal(readFileSync(join(live, ".neon"), "utf8"), '{"projectId":"p-dev"}\n', "and its .neon, so the rollout's neon deploy finds the project");
  assert.ok(existsSync(join(live, "node_modules")), "and its own dependencies");
  assert.equal(ensureLiveCheckout(dev, home), "unchanged", "a second run converges");
  assert.equal(ensureLiveCheckout(live, home), "unchanged", "and run from the clone itself too");

  put(join(dev, "hooks/report.ts"), 'console.log("edited");\n');
  assert.equal(readFileSync(join(live, "hooks/report.ts"), "utf8"), 'console.log("v0.3.0");\n', "editing the development checkout changes nothing live");

  // rollout --ref v0.2.0: the clone moves to the tag's commit, detached, and the heartbeat reports it.
  assert.equal(fetchRef(live, "v0.2.0"), v2, "a tag names its commit");
  checkOutDetached(live, v2);
  assert.equal(git(live, "rev-parse", "HEAD"), v2);
  assert.equal(git(live, "rev-parse", "--abbrev-ref", "HEAD"), "HEAD", "at a detached HEAD");
  assert.equal((await runnerVersion(() => undefined, live)).report().commit, v2, "the heartbeat's version.commit is the tag's commit");

  // A branch still works, and a tag moved on origin is fetched again.
  assert.equal(fetchRef(live, "main"), v3, "a branch names origin's head of it");
  git(dev, "tag", "-f", "v0.2.0", v3);
  git(dev, "push", "-q", "--force", "origin", "v0.2.0");
  assert.equal(fetchRef(live, "v0.2.0"), v3, "a moved tag is fetched again");
  assert.throws(() => fetchRef(live, "v9.9.9"), /no tag or branch v9\.9\.9/);

  // A machine set up fresh: there is nothing at the stable root yet.
  const fresh = join(temp, "fresh");
  assert.equal(ensureLiveCheckout(dev, fresh), "cloned");
  assert.equal(git(stableRoot(fresh), "rev-parse", "HEAD"), v3);
  // A directory there that is no checkout is someone's, so it is never replaced.
  const blocked = join(temp, "blocked");
  mkdirSync(stableRoot(blocked), { recursive: true });
  assert.throws(() => ensureLiveCheckout(dev, blocked), /not a git checkout/);
} finally {
  rmSync(temp, { recursive: true, force: true });
}

console.log("rollout regressions passed");
