import "./test-guard";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq, inArray } from "drizzle-orm";

const OWNER = "owner@example.com";
process.env.FACTORY_OWNER_EMAILS = OWNER;

const { db } = await import("../db/client");
const { intents, jobs, repoSettings } = await import("../db/schema");
const { linearJob } = await import("./fixtures");
const { jobId } = await import("../lib/sources/shapes");
const { TEST_MACHINE_ID } = await import("../lib/config");
const { demoAvailable, demoRefusal, demoSource, demoUrl, parseDemo, parseDemoTarget, prNumber, repoDemo } = await import("../lib/demo");
const { requestDemo } = await import("../lib/demo-actions");
const { parseRecipe } = await import("../lib/recipe");
const { INTENT_KINDS } = await import("../lib/intent-kinds");
const { demoPid, demoRuntime, reconcileDemos, startDemo, stopDemo } = await import("../runner/demos");

const stamp = Date.now() % 1_000_000;
const REPO = "example/demo-fixture";
const owner = { email: OWNER, emailVerified: true };
const deps = (user: typeof owner | null = owner) => ({ db, user: async () => user });

const sh = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(what: string, check: () => boolean | Promise<boolean>, ms = 10_000) {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// A fixture "GitHub": a bare origin whose refs/pull/<n>/head the runner fetches, and the factory checkout cloned from it.
const tmp = mkdtempSync(join(tmpdir(), "demo-regress-"));
const origin = join(tmp, "origin.git");
const work = join(tmp, "work");
const checkout = join(tmp, "checkout");
demoRuntime.root = join(tmp, "demos");
demoRuntime.graceMs = 1_000;
demoRuntime.checkouts = async () => new Map([[REPO, checkout]]);
execFileSync("git", ["init", "--quiet", "--bare", "-b", "main", origin]);
execFileSync("git", ["init", "--quiet", "-b", "main", work]);
sh(work, "config", "user.email", "t@example.com");
sh(work, "config", "user.name", "t");

/** Commits the recipe (or none) and points refs/pull/<pr>/head at it on the origin; returns the sha. */
function pushHead(pr: number, recipe: object | null, note: string) {
  rmSync(join(work, ".factory"), { recursive: true, force: true });
  if (recipe) {
    mkdirSync(join(work, ".factory"), { recursive: true });
    writeFileSync(join(work, ".factory/setup.json"), JSON.stringify(recipe));
  }
  writeFileSync(join(work, "note.txt"), note);
  sh(work, "add", "-A");
  sh(work, "commit", "--quiet", "-m", note);
  const sha = sh(work, "rev-parse", "HEAD");
  sh(work, "push", "--quiet", "--force", origin, `HEAD:refs/pull/${pr}/head`, "HEAD:refs/heads/main");
  return sha;
}
pushHead(1, null, "base");
execFileSync("git", ["clone", "--quiet", origin, checkout]);

const recipe = (command: string, url?: string) => ({ setup: ["echo setup-ran > setup.txt"], checks: {}, demo: { command, ...(url && { url }) } });

const ids: ReturnType<typeof jobId>[] = [];
async function insert(name: string, pr: number | null, over: Partial<typeof jobs.$inferInsert> = {}) {
  const key = `DEMO${name}-${stamp}`;
  const id = jobId("linear", `demo-regress-${key}`);
  ids.push(id);
  await db.insert(jobs).values(
    linearJob(`demo-regress-${key}`, key, { machine_id: TEST_MACHINE_ID, stage: "pr", repo: REPO, pr_url: pr === null ? null : `https://github.com/${REPO}/pull/${pr}`, ...over }),
  );
  return { id, key };
}
const demoOf = async (id: ReturnType<typeof jobId>) => parseDemo((await db.select().from(jobs).where(eq(jobs.id, id)))[0]!.demo);

const others: number[] = [];
try {
  // --- The rules the panel and runner share.
  assert.equal(demoAvailable({ pr_url: null }), false, "no PR, no demo");
  assert.equal(demoAvailable({ pr_url: "u" }), true, "a PR sent back for changes still has its demo");
  assert.equal(demoAvailable({ pr_url: "u" }), true);
  assert.equal(demoAvailable({ pr_url: "u" }), true, "merged or closed, a job with a PR keeps its demo");
  assert.match(demoRefusal({ pr_url: null })!, /no pull request/);
  assert.equal(demoRefusal({ pr_url: "u" }), null);
  const decision = (sha?: string) => ({
    outcome: "merge",
    reasons: [],
    autonomy: "auto",
    evaluatedAt: new Date().toISOString(),
    headSha: null,
    headSeenAt: null,
    stageEventId: null,
    ...(sha && { merged: { sha, method: "squash", at: new Date().toISOString(), base: "main", title: "t", commits: 1 } }),
  }) as NonNullable<typeof jobs.$inferInsert.merge_decision>;
  assert.deepEqual(demoSource({ stage: "merged", merge_decision: decision("abc") }), { kind: "merged", sha: "abc" }, "a merged job demos its merge commit");
  assert.deepEqual(demoSource({ stage: "merged", merge_decision: decision() }), { kind: "pr" }, "a merge made on GitHub falls back to the PR head");
  assert.deepEqual(demoSource({ stage: "pr", merge_decision: decision("abc") }), { kind: "pr" });
  // A repository's Try demo picks one of its jobs: a live demo first, else the newest merge, else the newest PR.
  const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute));
  const repoJob = (name: string, over: Partial<typeof jobs.$inferSelect>) =>
    ({ name, repo: REPO, pr_url: `https://github.com/${REPO}/pull/${name.length}`, stage: "pr", stage_at: null, claimed_at: at(0), demo: null, merge_decision: null, ...over }) as typeof jobs.$inferSelect & { name: string };
  const oldMerge = repoJob("old-merge", { stage: "merged", stage_at: at(5), claimed_at: at(1), merge_decision: decision("aaa") });
  const newMerge = repoJob("new-merge", { stage: "merged", stage_at: at(9), claimed_at: at(2), merge_decision: decision("bbb") });
  const open = repoJob("open", { stage: "pr", stage_at: at(8), claimed_at: at(7) });
  const repoNoPr = repoJob("no-pr", { pr_url: null, claimed_at: at(30) });
  const repoElsewhere = repoJob("elsewhere", { repo: "example/other", claimed_at: at(40) });
  const picked = repoDemo([oldMerge, open, newMerge, repoNoPr, repoElsewhere], REPO);
  assert.equal(picked?.job.name, "new-merge", "the newest merge commit is the repo's version");
  assert.equal(picked?.lastPr.name, "open", "the last PR is the newest the factory opened in the repo");
  assert.equal(picked?.lastMerged?.name, "new-merge");
  const live = { ...oldMerge, demo: { status: "running", machine: "m", head: "aaa", pid: 1, startedAt: at(0).toISOString() } } as typeof oldMerge;
  assert.equal(repoDemo([live, open, newMerge], REPO)?.job.name, "old-merge", "a running demo is the one the repo shows and stops");
  assert.equal(repoDemo([open], REPO)?.job.name, "open", "before any merge the newest PR is demoed");
  assert.equal(repoDemo([repoNoPr, repoElsewhere], REPO), null, "no PR in the repo, no demo");
  assert.equal(prNumber("https://github.com/o/r/pull/42"), "42");
  assert.equal(prNumber("https://example.com/x"), null);
  assert.equal(demoUrl("http://localhost:$PORT/x?p=${PORT}", 4321), "http://localhost:4321/x?p=4321");
  assert.equal(demoUrl(undefined, 1), undefined);
  assert.ok(parseRecipe(JSON.stringify(recipe("run", "http://localhost:$PORT"))).ok, "a recipe takes a demo");
  assert.ok(!parseRecipe(JSON.stringify({ setup: [], checks: {}, demo: { command: "x", extra: 1 } })).ok, "demo is strict");
  assert.equal(INTENT_KINDS.start_demo.route, "owner", "only the job's machine runs its demo");
  assert.equal(INTENT_KINDS.stop_demo.route, "owner");
  assert.equal(parseDemo({ status: "bogus" }), null);
  assert.equal(parseDemoTarget("main"), "main", "the repository's Try demo asks for main");
  assert.equal(parseDemoTarget(null), "job");
  assert.equal(parseDemoTarget("anything else"), "job");

  // --- The panel's request.
  const noPr = await insert("NOPR", null, { stage: "implementing" });
  const merged = await insert("MERGED", 1, { stage: "merged" });
  const req = await insert("REQ", 1);
  assert.deepEqual(await requestDemo(deps(null), req.id, "start"), { ok: false, message: "Only the factory owner can run a demo." });
  assert.match((await requestDemo(deps(), noPr.id, "start") as { message: string }).message, /no pull request/);
  assert.deepEqual(await requestDemo(deps(), merged.id, "start"), { ok: true }, "a merged job still offers its demo");
  assert.match((await requestDemo(deps(), req.id, "stop") as { message: string }).message, /No demo is running/);
  assert.deepEqual(await requestDemo(deps(), req.id, "start"), { ok: true });
  assert.equal((await demoOf(req.id))?.status, "starting", "the button shows the request at once");
  const recorded = await db.select().from(intents).where(and(eq(intents.job_id, req.id), eq(intents.kind, "start_demo")));
  assert.equal(recorded.length, 1, "one start_demo intent for the job's runner");
  assert.match((await requestDemo(deps(), req.id, "start") as { message: string }).message, /already starting/, "a second click doesn't queue another");
  assert.deepEqual(await requestDemo(deps(), req.id, "stop"), { ok: true }, "a starting demo can be stopped");
  assert.equal((await demoOf(req.id))?.status, "stopping");
  const onMain = await insert("REQMAIN", 1);
  assert.deepEqual(await requestDemo(deps(), onMain.id, "start", "main"), { ok: true });
  const [mainIntent] = await db.select().from(intents).where(and(eq(intents.job_id, onMain.id), eq(intents.kind, "start_demo")));
  assert.equal(mainIntent?.detail, "main", "a repository's start carries its target to the runner");
  assert.equal(recorded[0]?.detail, null, "a job's own start carries none");

  // --- The runner: start at the PR head, with setup first and PORT set.
  const web = await insert("WEB", 7);
  const head1 = pushHead(7, recipe('echo "port=$PORT" > port.txt; exec sleep 300', "http://localhost:$PORT"), "first");
  const started = await startDemo(web.id);
  assert.deepEqual(started, { demo: "running", head: head1 });
  const running = await demoOf(web.id);
  assert.equal(running?.status, "running");
  if (running?.status !== "running") throw new Error("unreachable");
  assert.equal(running.machine, TEST_MACHINE_ID);
  assert.equal(running.head, head1);
  assert.equal(running.source, "pr");
  const worktree = join(demoRuntime.root, web.key, "worktree");
  await until("the demo to write its port", () => existsSync(join(worktree, "port.txt")));
  const port = /port=(\d+)/.exec(readFileSync(join(worktree, "port.txt"), "utf8"))?.[1];
  assert.equal(running.url, `http://localhost:${port}`, "the panel links to the port the demo was given");
  assert.equal(readFileSync(join(worktree, "setup.txt"), "utf8").trim(), "setup-ran", "setup runs before the demo");
  assert.equal(sh(worktree, "rev-parse", "HEAD"), head1, "the worktree is the PR head");
  assert.equal(await demoPid(web.key), running.pid);

  // A restart after a new push runs the new head and ends the old process.
  const head2 = pushHead(7, recipe("exec sleep 300", "http://localhost:$PORT"), "second");
  assert.deepEqual(await startDemo(web.id), { demo: "running", head: head2 });
  const restarted = await demoOf(web.id);
  assert.ok(restarted?.status === "running" && restarted.pid !== running.pid);
  await until("the first demo to end", () => !alive(running.pid));
  assert.equal((await demoOf(web.id))?.status, "running", "the old process's exit doesn't touch the new demo's record");

  // Stop: the group ends, the worktree goes, the record says why.
  assert.deepEqual(await stopDemo(web.id, "Stopped from the panel."), { demo: "stopped", message: "Stopped from the panel." });
  assert.ok(restarted?.status === "running");
  await until("the stopped demo to end", () => !alive(restarted.pid));
  assert.ok(!existsSync(worktree), "the demo worktree is removed");
  assert.deepEqual(await demoOf(web.id), { status: "stopped", reason: "Stopped from the panel.", at: (await demoOf(web.id) as { at: string }).at, head: head2 });

  // --- A desktop demo has no url; one that crashes is recorded failed with its log.
  const crash = await insert("CRASH", 8);
  pushHead(8, recipe("echo boom-on-stderr >&2; exit 3"), "crash");
  assert.equal((await startDemo(crash.id)).demo, "running");
  const crashing = await demoOf(crash.id);
  assert.ok(crashing?.status === "running" && crashing.url === undefined, "no url for a window demo");
  await until("the crash to be recorded", async () => (await demoOf(crash.id))?.status === "failed");
  const crashed = await demoOf(crash.id);
  assert.ok(crashed?.status === "failed");
  assert.match(crashed.message, /code 3/);
  assert.match(crashed.log ?? "", /boom-on-stderr/, "the failure keeps the log's last lines");

  // --- A head with no demo command, or no recipe at all, says what to add.
  const bare = await insert("BARE", 9);
  pushHead(9, { setup: [], checks: {} }, "no demo");
  assert.equal((await startDemo(bare.id)).demo, "failed");
  assert.match((await demoOf(bare.id) as { message: string }).message, /has no "demo" command/);
  pushHead(9, null, "no recipe");
  await startDemo(bare.id);
  assert.match((await demoOf(bare.id) as { message: string }).message, /Neither the PR head, the default branch nor onboarding has \.factory\/setup\.json/);

  // Onboarding's recipe, its PR not merged yet, runs the demo of a head and a main without one.
  await db.insert(repoSettings).values({ repo: REPO, onboarding_detail: { recipe: recipe("exec sleep 300"), recipeSource: "agent" }, updated_at: new Date(), updated_by: "test" });
  assert.equal((await startDemo(bare.id)).demo, "running", "the stored onboarding recipe stands in");
  await stopDemo(bare.id, "done");
  await db.delete(repoSettings).where(eq(repoSettings.repo, REPO));

  // A commit from before the repo had a recipe runs with the one on the default branch.
  const old = await insert("OLD", 13);
  const oldHead = pushHead(13, null, "before the recipe");
  sh(work, "commit", "--quiet", "--allow-empty", "-m", "recipe lands");
  mkdirSync(join(work, ".factory"), { recursive: true });
  writeFileSync(join(work, ".factory/setup.json"), JSON.stringify(recipe("exec sleep 300")));
  sh(work, "add", "-A");
  sh(work, "commit", "--quiet", "-m", "recipe");
  sh(work, "push", "--quiet", "--force", origin, "HEAD:refs/heads/main");
  assert.deepEqual(await startDemo(old.id), { demo: "running", head: oldHead }, "the old head runs with main's recipe");
  assert.ok(!existsSync(join(demoRuntime.root, old.key, "worktree", ".factory")), "the worktree stays the job's commit");
  await stopDemo(old.id, "done");

  // A repo this machine doesn't check out.
  const elsewhere = await insert("ELSE", 7, { repo: "example/not-here" });
  await startDemo(elsewhere.id);
  assert.match((await demoOf(elsewhere.id) as { message: string }).message, /no checkout of example\/not-here/);

  // --- A merged job runs its merge commit, not the PR head.
  const mergeSha = pushHead(12, recipe("exec sleep 300"), "merge commit");
  pushHead(12, recipe("exec sleep 300"), "later pr head");
  const landed = await insert("LANDED", 12, { stage: "merged", merge_decision: decision(mergeSha) });
  assert.deepEqual(await startDemo(landed.id), { demo: "running", head: mergeSha });
  const landedDemo = await demoOf(landed.id);
  assert.ok(landedDemo?.status === "running" && landedDemo.source === "merged");
  assert.equal(sh(join(demoRuntime.root, landed.key, "worktree"), "rev-parse", "HEAD"), mergeSha, "the worktree is the merge commit");
  await stopDemo(landed.id, "done");

  // --- The repository's Try demo runs main's head, wherever main moved since, factory merge or not.
  sh(work, "commit", "--quiet", "--allow-empty", "-m", "merged by hand, outside the factory");
  sh(work, "push", "--quiet", "--force", origin, "HEAD:refs/heads/main");
  const mainHead = sh(work, "rev-parse", "HEAD");
  assert.notEqual(mainHead, mergeSha);
  assert.deepEqual(await startDemo(landed.id, "main"), { demo: "running", head: mainHead }, "main's head, not the job's merge commit");
  const mainDemo = await demoOf(landed.id);
  assert.ok(mainDemo?.status === "running" && mainDemo.source === "main", "the record says it runs main");
  assert.equal(sh(join(demoRuntime.root, landed.key, "worktree"), "rev-parse", "HEAD"), mainHead);
  await stopDemo(landed.id, "done");

  // --- The tick: a merged job keeps its demo; a demo whose process is gone is recorded.
  const mergedLater = await insert("TICK", 10);
  pushHead(10, recipe("exec sleep 300"), "tick");
  await startDemo(mergedLater.id);
  const tickPid = (await demoOf(mergedLater.id) as { pid: number }).pid;
  await db.update(jobs).set({ stage: "merged" }).where(eq(jobs.id, mergedLater.id));
  const gone = await insert("GONE", 10);
  await startDemo(gone.id);
  const gonePid = (await demoOf(gone.id) as { pid: number }).pid;
  process.kill(-gonePid, "SIGKILL");
  await until("the killed demo to end", () => !alive(gonePid));
  // The exit handler records it first; put it back to running, as after a runner restart that lost the handler, so the tick must find it.
  await until("the exit to be recorded", async () => (await demoOf(gone.id))?.status === "failed");
  await db.update(jobs).set({ demo: { status: "running", machine: TEST_MACHINE_ID, head: "x", pid: gonePid, startedAt: new Date().toISOString() } }).where(eq(jobs.id, gone.id));
  const ticked = await reconcileDemos();
  assert.ok(!ticked.some((t) => t.startsWith(mergedLater.key)), JSON.stringify(ticked));
  assert.ok(ticked.includes(`${gone.key}: gone`), JSON.stringify(ticked));
  assert.ok(alive(tickPid), "a merge leaves the demo running");
  assert.equal((await demoOf(mergedLater.id))?.status, "running");
  assert.match((await demoOf(gone.id) as { message: string }).message, /no longer running/);

  // --- Never another process: a pid file naming something the runner didn't start is left alone.
  const stranger = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
  others.push(stranger.pid!);
  const foreign = await insert("FOREIGN", 11);
  mkdirSync(join(demoRuntime.root, foreign.key), { recursive: true });
  writeFileSync(join(demoRuntime.root, foreign.key, "demo.pid"), String(stranger.pid));
  assert.equal(await demoPid(foreign.key), null, "a pid whose process isn't this job's script is not the demo");
  await db.update(jobs).set({ demo: { status: "running", machine: TEST_MACHINE_ID, head: "x", pid: stranger.pid!, startedAt: new Date().toISOString() } }).where(eq(jobs.id, foreign.id));
  await stopDemo(foreign.id, "test");
  assert.ok(alive(stranger.pid!), "stopping a demo never signals a process it didn't start");

  console.log("demo regressions passed");
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  for (const pid of others) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // gone
    }
  }
  for (const id of ids) await stopDemo(id, "cleanup").catch(() => undefined);
  await db.delete(repoSettings).where(eq(repoSettings.repo, REPO));
  if (ids.length) {
    await db.delete(intents).where(inArray(intents.job_id, ids));
    await db.delete(jobs).where(inArray(jobs.id, ids));
  }
  rmSync(tmp, { recursive: true, force: true });
  process.exit(process.exitCode ?? 0);
}
