import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadConfig, loadLimits } from "../lib/config";
import { checkOutDetached, ensureLiveCheckout, fetchRef, stableRoot } from "../lib/factory-root";
import { anchorEvents, checkPlaybookAnchors } from "../lib/playbook-anchors";
import { CHECK_NAME, checkRefusal, checkState, readRollout, ROLLOUT_PATH, startupVerdict, touchedInputs } from "../lib/rollout";
import { journalArgs, LAUNCHD_LOG, PANEL_UNIT, userUnit } from "../lib/runner-service";
import { imageProblem, IMAGE_BUNDLES, readSandboxImage } from "../lib/sandbox";

// Rolls a ref, a release tag or by default main, out to the live setup, in the order the parts
// depend on each other, and stops at the first failure:
//   0. refuse a commit whose factory-checks CI run did not pass (--skip-checks rolls it out anyway)
//   1. refuse while this machine's runner has jobs in flight (--wait waits for them instead)
//   2. stop the runner, check the live checkout out at the ref's commit (detached) and bun install
//   3. bun run db:migrate, then rebuild, reinstall (scripts/install-panel.ts) and restart the panel
//      when this machine serves it (the systemd user unit marshal-factory-panel.service)
//   4. redeploy the ingest Function when its bundle's inputs changed since the last rollout
//   5. rebuild the sandbox image when its pins drifted or its bundles' inputs changed since it was built,
//      and warn about each sentence the factory playbook patches that the installed PStack no longer has
//   6. reinstall the runner and wait for its first clean tick
//   7. run the smoke checks (smoke/<KEY>.ts) added or changed since the last rollout against the live
//      panel, comment each result on its key's Linear issue, and on a failure suggest a revert
// Then it records the commit in ~/.config/marshal-factory/rollout.json for the next run, and whether
// it skipped the checks.
//   bun scripts/rollout.ts [--ref <tag or branch>] [--wait] [--canary] [--force] [--skip-checks]
// The live checkout is the clone at the stable root (lib/factory-root.ts), made from this checkout
// when it is missing or still a link. It is the only target: the installers point the units at it.
// --ref names what origin calls the commit to roll out; main when omitted. --canary runs
// scripts/canary.ts afterwards. --force rolls out even when the commit was rolled out already.
// Steps 3 to 7 run in a fresh process from the pulled checkout's script, so they are the new code's.

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const option = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const checkout = stableRoot();
const ref = option("--ref") ?? "main";
const ALREADY_STOPPED = "--runner-stopped";
// The panel served from the live checkout: its build must follow the pull.
const localPanel = process.platform === "linux" && existsSync(userUnit(PANEL_UNIT).path);

const t0 = Date.now();
const log = (message: string) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0)}s] ${message}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class StepError extends Error {}
let runnerStopped = flag(ALREADY_STOPPED);

/** Runs a command in the checkout with its output shown, failing the rollout when it fails. */
function run(command: string, commandArgs: string[]) {
  log(`$ ${[command, ...commandArgs].join(" ")}`);
  const result = spawnSync(command, commandArgs, { cwd: checkout, stdio: "inherit" });
  if (result.status !== 0) throw new StepError(`${command} ${commandArgs.join(" ")} exited ${result.status ?? result.signal}`);
}
const read = (command: string, commandArgs: string[]) => execFileSync(command, commandArgs, { cwd: checkout, encoding: "utf8" }).trim();
const git = (...gitArgs: string[]) => read("git", gitArgs);

async function waitFor<T>(what: string, timeoutMs: number, everyMs: number, check: () => Promise<T | undefined> | T | undefined) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new StepError(`gave up waiting for ${what} after ${Math.round(timeoutMs / 60_000)} minutes`);
    await sleep(everyMs);
  }
}

/** Stops the rollout unless CI's factory-checks run on this commit passed. */
function requirePassedChecks(sha: string) {
  if (flag("--skip-checks")) {
    log(`checks: --skip-checks, so ${sha.slice(0, 7)} goes live without a passed ${CHECK_NAME} run`);
    return;
  }
  const refusal = checkRefusal(sha, checkState(JSON.parse(read("gh", ["api", `repos/{owner}/{repo}/commits/${sha}/check-runs?check_name=${CHECK_NAME}&per_page=100`]))));
  if (refusal) throw new StepError(`${refusal}; --skip-checks rolls it out anyway`);
  log(`checks: ${CHECK_NAME} passed on ${sha.slice(0, 7)}`);
}

/** This machine's jobs whose thread is working or stopping, counted as the runner counts them. */
async function inFlight() {
  const { machineInFlight } = await import(join(checkout, "runner/ops.ts"));
  const { thisMachine } = await import(join(checkout, "runner/heartbeat.ts"));
  return (await machineInFlight((await thisMachine()).id)) as number;
}

async function beforePull() {
  const live = ensureLiveCheckout(join(import.meta.dirname, ".."));
  if (live !== "unchanged") log(`${live} the live checkout ${checkout} from ${join(import.meta.dirname, "..")}`);
  if (git("status", "--porcelain", "--untracked-files=no") !== "") throw new StepError(`${checkout} has uncommitted changes`);
  let target: string;
  try {
    target = fetchRef(checkout, ref);
  } catch (error) {
    throw new StepError(error instanceof Error ? error.message : String(error));
  }
  const last = readRollout();
  if (last?.commit === target && git("rev-parse", "HEAD") === target && !flag("--force")) {
    log(`${target.slice(0, 7)} is rolled out already (${last.at}); --force rolls it out again`);
    return false;
  }
  log(`rolling out ${ref} (${target.slice(0, 7)}) to ${checkout}; last rollout ${last ? `${last.commit.slice(0, 7)} at ${last.at}` : "none recorded"}`);
  requirePassedChecks(target);

  process.chdir(checkout);
  process.loadEnvFile(".env.local");
  let busy = await inFlight();
  if (busy > 0 && !flag("--wait")) throw new StepError(`${busy} job(s) in flight on this machine; rerun with --wait to wait for them`);
  if (busy > 0) {
    log(`${busy} job(s) in flight; waiting until none is`);
    await waitFor("jobs in flight to finish", 6 * 3_600_000, 60_000, async () => ((busy = await inFlight()) === 0 ? true : undefined));
  }
  run("bun", ["scripts/install-runner.ts", "--uninstall"]);
  runnerStopped = true;
  // The runner may have claimed a job between the count and the stop.
  busy = await inFlight();
  if (busy > 0) {
    run("bun", ["scripts/install-runner.ts"]);
    runnerStopped = false;
    throw new StepError(`a job was claimed while stopping the runner; it runs again, rerun the rollout${flag("--wait") ? "" : " with --wait"}`);
  }
  // The fetched commit, not a fresh fetch: the ref may have moved past the commit whose checks passed.
  log(`$ git checkout --detach ${target}`);
  checkOutDetached(checkout, target);
  run("bun", ["install"]);
  return true;
}

/** The files a Bun bundle of these entry points is built from, relative to the checkout. */
function bundleInputs(entries: readonly string[]) {
  const dir = mkdtempSync(join(tmpdir(), "rollout-bundle-"));
  try {
    execFileSync("bun", ["build", ...entries, "--target=bun", "--root", ".", "--outdir", join(dir, "out"), `--metafile=${join(dir, "meta.json")}`], { cwd: checkout, stdio: "ignore" });
    return Object.keys((JSON.parse(readFileSync(join(dir, "meta.json"), "utf8")) as { inputs: Record<string, unknown> }).inputs);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Files changed between a commit and HEAD, or null when the commit is unknown here. */
function changedSince(commit: string | undefined) {
  if (!commit) return null;
  try {
    return git("diff", "--name-only", commit, "HEAD").split("\n").filter(Boolean);
  } catch {
    return null;
  }
}

async function afterPull() {
  process.chdir(checkout);
  process.loadEnvFile(".env.local");
  const head = git("rev-parse", "HEAD");
  const last = readRollout();

  run("bun", ["run", "db:migrate"]);
  if (localPanel) {
    run("bun", ["run", "build"]);
    // Rewrites a unit that serves another checkout, such as a hand-made one, to serve this one.
    run("bun", ["scripts/install-panel.ts"]);
    run("systemctl", ["--user", "restart", PANEL_UNIT]);
  }

  const ingestChanged = changedSince(last?.commit);
  const ingestTouched = ingestChanged && touchedInputs(ingestChanged, bundleInputs(["functions/ingest/index.ts"]));
  if (ingestTouched === null) log("ingest: no earlier rollout to compare with, so it is deployed");
  else if (ingestTouched.length > 0) log(`ingest: ${ingestTouched.join(", ")} changed`);
  if (ingestTouched === null || ingestTouched.length > 0) run("neon", ["functions", "deploy", "ingest", "--branch", "main", "--src", "functions/ingest/index.ts"]);
  else log("ingest: unchanged since the last rollout, not deployed");

  const image = readSandboxImage();
  if (!image) log("image: none was ever built on this machine (no Modal jobs), not built");
  else {
    const problem = imageProblem(image, loadLimits().sandbox);
    const imageChanged = changedSince(image.factoryCommit);
    const imageTouched = imageChanged && touchedInputs(imageChanged, [...(bundleInputs(IMAGE_BUNDLES)), "scripts/sandbox-image.ts", "lib/sandbox-image-build.ts"]);
    const why = [problem, imageTouched === null ? `its commit ${image.factoryCommit.slice(0, 7)} is not in this checkout` : imageTouched.length > 0 && `${imageTouched.join(", ")} changed`].filter(Boolean);
    if (why.length > 0) {
      log(`image: rebuilding, ${why.join("; ")}`);
      run("bun", ["scripts/sandbox-image.ts"]);
    } else log(`image: ${image.imageId} is current (built from ${image.factoryCommit.slice(0, 7)})`);
  }

  // A missing anchor only warns: the runner still works, and the playbook edit is a follow-up.
  for (const [event, detail] of anchorEvents(checkPlaybookAnchors())) log(`${event} ${JSON.stringify(detail)}`);

  const logSinceRestart = runnerLog();
  run("bun", ["scripts/install-runner.ts"]);
  runnerStopped = false;
  log("waiting for the runner's first tick");
  const verdict = await waitFor("the runner's first tick", 15 * 60_000, 5_000, () => {
    const v = startupVerdict(logSinceRestart().split("\n"));
    return v.state === "waiting" ? undefined : v;
  });
  if (verdict.state === "failed") throw new StepError(`the runner came up unhealthy: ${verdict.why}`);
  log(`runner ticked cleanly at ${verdict.at}`);

  // Unrecorded on a failure, so the next rollout runs the failing check again.
  await smoke(head, last?.commit);

  mkdirSync(dirname(ROLLOUT_PATH), { recursive: true });
  writeFileSync(ROLLOUT_PATH, `${JSON.stringify({ commit: head, at: new Date().toISOString(), ...(flag("--skip-checks") && { skippedChecks: true }) }, null, 2)}\n`);
  chmodSync(ROLLOUT_PATH, 0o600);
  log(`rolled out ${head.slice(0, 7)}${flag("--skip-checks") ? " with its checks skipped" : ""}; recorded in ${ROLLOUT_PATH}`);
}

/** Runs the smoke checks the diff since the last rollout added or changed. It reports and suggests a revert; it never reverts. */
async function smoke(head: string, lastCommit: string | undefined) {
  // Imported here so a checkout without Playwright installed still runs the steps before this one.
  const { revertCommand, rolloutSmokeKeys, runSmoke, smokeComment, smokeStepPasses } = await import("./smoke");
  const { smokeCommenter } = await import("../lib/sources/linear");
  const changed = changedSince(lastCommit);
  if (changed === null) return log("smoke: no earlier rollout to compare with, so no checks run");
  const keys = rolloutSmokeKeys(changed);
  if (keys.length === 0) return log("smoke: no smoke check added or changed since the last rollout");
  log(`smoke: running ${keys.join(", ")} against the live panel`);
  const run = await runSmoke({ keys });
  if (run.kind === "session") return log(run.message);

  for (const result of run.results) {
    const comment = smokeComment(result);
    log(comment.body);
    try {
      await smokeCommenter(loadConfig().linearApiKey)(comment.issue, head, comment.body);
    } catch (error) {
      log(`smoke: could not comment on ${comment.issue}: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (result.ok) continue;
    if (result.error !== undefined) console.error(result.error instanceof Error ? (result.error.stack ?? result.error.message) : String(result.error));
    const file = `smoke/${result.key}.ts`;
    const added = git("log", "--first-parent", "--diff-filter=A", "--format=%H %P", "-1", "HEAD", "--", file).split(" ").filter(Boolean);
    if (added.length > 0) log(`smoke: to undo the change that added ${file}: ${revertCommand(added[0]!, added.length - 1)}`);
  }
  if (!smokeStepPasses(run)) throw new StepError("a smoke check failed; the runner is running the new commit, and nothing was reverted");
}

/** Reads the runner's log from now on: the journal on Linux, launchd's log file on macOS. */
function runnerLog() {
  if (process.platform === "linux") {
    const since = new Date();
    return () => read("journalctl", journalArgs(since));
  }
  const offset = existsSync(LAUNCHD_LOG) ? statSync(LAUNCHD_LOG).size : 0;
  return () => readFrom(LAUNCHD_LOG, offset);
}

function readFrom(path: string, offset: number) {
  if (!existsSync(path)) return "";
  const size = statSync(path).size;
  if (size <= offset) return "";
  const buffer = Buffer.alloc(size - offset);
  const fd = openSync(path, "r");
  try {
    readSync(fd, buffer, 0, buffer.length, offset);
  } finally {
    closeSync(fd);
  }
  return buffer.toString("utf8");
}

try {
  if (flag("--after-pull")) await afterPull();
  else {
    if (await beforePull()) {
      // The pulled checkout's own rollout script does the rest, so a change to it applies at once.
      const next = existsSync(join(checkout, "scripts/rollout.ts")) ? join(checkout, "scripts/rollout.ts") : import.meta.filename;
      const rest = spawnSync("bun", [next, "--after-pull", ALREADY_STOPPED, ...(flag("--skip-checks") ? ["--skip-checks"] : [])], { cwd: checkout, stdio: "inherit" });
      if (rest.status !== 0) process.exit(rest.status ?? 1);
      runnerStopped = false;
    }
    if (flag("--canary")) run("bun", [join(import.meta.dirname, "canary.ts"), "--checkout", checkout]);
  }
  process.exit(0);
} catch (error) {
  console.error(`rollout stopped: ${error instanceof Error ? error.message : String(error)}`);
  if (runnerStopped) console.error("The runner is stopped. Fix the cause and run the rollout again, or start the runner as it is with bun scripts/install-runner.ts.");
  if (!(error instanceof StepError) && error instanceof Error) console.error(error.stack);
  process.exit(1);
}
