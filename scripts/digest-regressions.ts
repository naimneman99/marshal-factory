import assert from "node:assert/strict";
import { digestDue, digestFacts, FLAG_NAMES, titlesOverlap, type DigestIssue, type DigestJob, type DigestPr, type FlagName } from "../lib/digest";

const now = new Date("2026-12-18T12:00:00Z");
const daysAgo = (days: number) => new Date(now.getTime() - days * 86_400_000).toISOString();

let n = 0;
function issue(over: Partial<DigestIssue> = {}): DigestIssue {
  n++;
  return {
    id: `issue-${n}`,
    key: `INS-${n}`,
    title: `Unrelated work number ${n}`,
    url: `https://linear.app/x/issue/INS-${n}`,
    state: { name: "Todo", type: "unstarted" },
    labels: [],
    createdAt: daysAgo(30),
    updatedAt: daysAgo(1),
    project: null,
    repo: null,
    version: null,
    milestone: null,
    ...over,
  };
}
const job = (of: DigestIssue, over: Partial<DigestJob> = {}): DigestJob => ({ externalId: of.id, key: of.key, title: of.title, stage: "implementing", stageAt: daysAgo(1), usageLimited: false, ...over });
const pr = (of: DigestIssue, state: DigestPr["state"]): DigestPr => ({ externalId: of.id, url: `https://github.com/o/r/pull/${of.key}`, state });

/** The flags digestFacts raises on the one issue under test. */
function flagsOf(subject: DigestIssue, jobs: DigestJob[] = [], prs: DigestPr[] = []): FlagName[] {
  const facts = digestFacts([subject], jobs, prs, now);
  return facts.issues[0]!.flags.map((f) => f.flag);
}
const has = (flag: FlagName, flags: FlagName[], message: string) => assert.ok(flags.includes(flag), `${message}: got ${flags.join(", ") || "none"}`);
const lacks = (flag: FlagName, flags: FlagName[], message: string) => assert.ok(!flags.includes(flag), `${message}: got ${flags.join(", ")}`);

// waiting on the owner for more than 3 days
{
  const a = issue({ state: { name: "In Progress", type: "started" } });
  has("waitingOnOwner", flagsOf(a, [job(a, { stage: "waiting", stageAt: daysAgo(14) })]), "a question 14 days old");
  lacks("waitingOnOwner", flagsOf(a, [job(a, { stage: "waiting", stageAt: daysAgo(2) })]), "a question 2 days old");
  lacks("waitingOnOwner", flagsOf(a, [job(a, { stage: "waiting", stageAt: daysAgo(14), usageLimited: true })]), "a usage-limit wait ends by itself");
  lacks("waitingOnOwner", flagsOf(a, [job(a, { stage: "implementing", stageAt: daysAgo(14) })]), "a working job");
}

// In Progress with no job
{
  const a = issue({ state: { name: "In Progress", type: "started" } });
  has("inProgressWithoutJob", flagsOf(a), "in progress and no job");
  has("inProgressWithoutJob", flagsOf(a, [job(a, { stage: "failed" })]), "in progress and only a failed job");
  lacks("inProgressWithoutJob", flagsOf(a, [job(a)]), "in progress with a working job");
  lacks("inProgressWithoutJob", flagsOf(issue()), "not started");
}

// the factory label on an [owner] issue
{
  has("factoryLabelOnOwnerTask", flagsOf(issue({ title: "[owner] Cut v0.2.0", labels: ["Factory"] })), "an [owner] task labelled factory");
  lacks("factoryLabelOnOwnerTask", flagsOf(issue({ title: "[owner] Cut v0.2.0", labels: ["release"] })), "an [owner] task without the label");
  lacks("factoryLabelOnOwnerTask", flagsOf(issue({ title: "Add the digest", labels: ["factory"] })), "a factory task");
  const custom = digestFacts([issue({ title: "[owner] Trial", labels: ["bots"] })], [], [], now, { label: "bots" });
  assert.deepEqual(custom.issues[0]!.flags.map((f) => f.flag), ["factoryLabelOnOwnerTask"], "the configured label, not the literal factory");
}

// Backlog and untouched for more than 14 days
{
  const backlog = { name: "Backlog", type: "backlog" };
  has("staleBacklog", flagsOf(issue({ state: backlog, updatedAt: daysAgo(15) })), "untouched for 15 days");
  lacks("staleBacklog", flagsOf(issue({ state: backlog, updatedAt: daysAgo(13) })), "touched 13 days ago");
  lacks("staleBacklog", flagsOf(issue({ updatedAt: daysAgo(40) })), "an old Todo is not in Backlog");
}

// Done in Linear with the PR still open
{
  const done = issue({ state: { name: "Done", type: "completed" } });
  has("closedWithOpenPr", flagsOf(done, [job(done, { stage: "pr" })], [pr(done, "open")]), "done with an open PR");
  lacks("closedWithOpenPr", flagsOf(done, [job(done, { stage: "merged" })], [pr(done, "merged")]), "done with a merged PR");
  const open = issue();
  lacks("closedWithOpenPr", flagsOf(open, [job(open, { stage: "pr" })], [pr(open, "open")]), "open with an open PR");
}

// PR merged with the issue still open
{
  const open = issue({ state: { name: "In Review", type: "started" } });
  has("mergedWithOpenIssue", flagsOf(open, [job(open, { stage: "merged" })], [pr(open, "merged")]), "merged and still In Review");
  lacks("mergedWithOpenIssue", flagsOf(open, [job(open, { stage: "pr" })], [pr(open, "open")]), "an open PR");
  const done = issue({ state: { name: "Done", type: "completed" } });
  lacks("mergedWithOpenIssue", flagsOf(done, [job(done, { stage: "merged" })], [pr(done, "merged")]), "merged and done");
}

// a title that overlaps a merged job's title
{
  const old = issue({ title: "Catalog page: add price filters", createdAt: daysAgo(14) });
  const redesign = issue({ title: "Redesign the catalog page with price filters", state: { name: "Done", type: "completed" } });
  const merged = job(redesign, { stage: "merged", stageAt: daysAgo(2) });
  const facts = digestFacts([old], [merged], [pr(redesign, "merged")], now);
  assert.deepEqual(facts.issues[0]!.flags, [{ flag: "maybeSuperseded", detail: `title overlaps merged ${redesign.key}` }], "names the merged job");
  lacks("maybeSuperseded", flagsOf(old, [job(redesign, { stage: "merged", stageAt: daysAgo(20) })]), "a merge older than the issue cannot supersede it");
  lacks("maybeSuperseded", flagsOf(old, [job(redesign, { stage: "pr", stageAt: daysAgo(2) })]), "an unmerged job");
  lacks("maybeSuperseded", flagsOf(old, [job(old, { stage: "merged", title: old.title })], [pr(old, "merged")]), "its own merged job");
  lacks("maybeSuperseded", flagsOf(issue({ title: "Runner publishes queue activity" }), [merged]), "unrelated titles");
  assert.equal(titlesOverlap("[owner] Trial run", "Trial run of the panel"), true, "two shared words over a short title");
  assert.equal(titlesOverlap("[marshal-factory] Bench page", "[marshal-factory] Digest card"), false, "a shared leading tag is not overlap");
  assert.equal(titlesOverlap("Fix the panel login", "Panel shows activity bar"), false, "one shared word is not overlap");
}

// The facts: a row per issue with its job, PR, project facts, and a count per flag.
{
  const a = issue({ state: { name: "In Progress", type: "started" }, project: "Catalog", repo: "shop", version: "v0.3.0", milestone: "M1" });
  const b = issue({ title: "[owner] Release", labels: ["factory"], state: { name: "Backlog", type: "backlog" }, updatedAt: daysAgo(20) });
  const facts = digestFacts([a, b], [], [], now);
  assert.equal(facts.at, now.toISOString());
  assert.deepEqual(Object.keys(facts.counts).sort(), [...FLAG_NAMES].sort(), "every flag has a count, zero included");
  assert.deepEqual(
    Object.entries(facts.counts).filter(([, c]) => c > 0).sort(),
    [["factoryLabelOnOwnerTask", 1], ["inProgressWithoutJob", 1], ["staleBacklog", 1]],
  );
  assert.deepEqual([facts.issues[0]!.project, facts.issues[0]!.repo, facts.issues[0]!.version, facts.issues[0]!.milestone, facts.issues[0]!.job, facts.issues[0]!.pr], ["Catalog", "shop", "v0.3.0", "M1", null, null]);
  assert.deepEqual(JSON.parse(JSON.stringify(facts)), facts, "plain JSON for the jsonb column");
}

// Scheduling, in local time.
{
  const at = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute);
  const hours = [9, 17];
  assert.equal(digestDue(hours, at(18, 8), at(17, 17))?.getTime(), undefined, "before 9 the 17:00 digest of yesterday covers it");
  assert.deepEqual(digestDue(hours, at(18, 9), at(17, 17)), at(18, 9), "due on the hour");
  assert.deepEqual(digestDue(hours, at(18, 9, 30), at(17, 17)), at(18, 9), "owed at the next tick after the hour");
  assert.equal(digestDue(hours, at(18, 9, 30), at(18, 9)), null, "written once per slot, so a restart writes no second row");
  assert.deepEqual(digestDue(hours, at(18, 18), at(18, 9)), at(18, 17));
  assert.deepEqual(digestDue(hours, at(18, 8), at(17, 9)), at(17, 17), "yesterday's missed 17:00 runs this morning");
  assert.deepEqual(digestDue(hours, at(19, 20), at(17, 17)), at(19, 17), "several missed slots write one digest, for the latest");
  assert.deepEqual(digestDue(hours, at(18, 10), null), at(18, 9), "the first digest");
  assert.equal(digestDue([], at(18, 10), null), null, "no hours, no digest");
  assert.deepEqual(digestDue([17, 9], at(18, 18), at(18, 9)), at(18, 17), "the hours in any order");
}

// Linear: the project's Repo and Version labels become the issue's repo and version. The query is in linear-regressions.
{
  const { linearDigestIssue } = await import("../lib/sources/linear");
  const node = (id: string) => ({
    id,
    identifier: `INS-${id}`,
    title: "t",
    url: "u",
    createdAt: daysAgo(3),
    updatedAt: daysAgo(1),
    state: { name: "Backlog", type: "backlog" },
    labels: { nodes: [{ name: "factory" }] },
    project: { name: "Catalog", labels: { nodes: [{ name: "shop", parent: { name: "Repo" } }, { name: "v0.3.0", parent: { name: "Version" } }, { name: "loose" }] } },
    projectMilestone: { name: "M1" },
  });
  const got = [node("1")];
  const mapped = linearDigestIssue(got[0]!);
  assert.deepEqual([mapped.key, mapped.labels, mapped.project, mapped.repo, mapped.version, mapped.milestone], ["INS-1", ["factory"], "Catalog", "shop", "v0.3.0", "M1"]);
  assert.deepEqual([linearDigestIssue({ ...got[0]!, project: null, projectMilestone: null })].map((i) => [i.project, i.repo, i.version, i.milestone]), [[null, null, null, null]], "an issue in no project");
}

console.log("digest regressions passed");
