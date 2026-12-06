import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RepoSettingsRow } from "../db/schema";
import type { RepoRequest } from "../lib/github/app";
import type { GithubDeps, GithubJobs } from "../lib/sources/github";
import type { Job } from "../lib/sources/types";

// The GitHub Issues adapter against an in-memory GitHub: intake and keys, claim and stage
// write-backs on replay, replies, stops, requeue, overrides, the App's deliveries, filing and
// images. It touches no database, so it also runs on its own: `bun scripts/github-source-regressions.ts`.
// Test mode stays on, so a request that slips past the fakes to the live App throws.
process.env.FACTORY_TEST_BRANCH_ID ??= "github-source-standalone";

const { createGithubAdapter, githubIssueIntent, githubOverrides, issueKey, planGithubResume } = await import("../lib/sources/github");
const { GitHubError } = await import("../lib/github/app");
const { SourceGoneError } = await import("../lib/sources/types");
const { SOURCES, isJobSource } = await import("../lib/sources");

const A = "acme/compusud";
const B = "acme/web-app";
const ONBOARDING = "acme/onboarding";
const OFF = "acme/legacy";

type FakeIssue = {
  id: number;
  number: number;
  repo: string;
  title: string;
  body: string | null;
  html?: string;
  state: "open" | "closed";
  state_reason: string | null;
  labels: string[];
  assignees: string[];
  pr?: boolean;
  deleted?: boolean;
  movedTo?: string;
};
type FakeComment = { id: number; body: string; created_at: string; user: { login: string; type: string } };

const APP = { login: "instelit[bot]", type: "Bot" };
const ALICE = { login: "alice", type: "User" };
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** GitHub's issue, comment and label endpoints over in-memory repos; requests as the App post as its bot. */
function fakeGithub() {
  const issues: FakeIssue[] = [];
  const comments = new Map<number, FakeComment[]>();
  const repoLabels = new Map<string, string[]>();
  const requests: string[] = [];
  const failing = new Set<string>();
  let nextId = 5000;
  let clock = 0;
  const now = () => new Date(Date.UTC(2026, 11, 1, 0, 0, clock++)).toISOString();
  const labelsOf = (repo: string) => repoLabels.get(repo) ?? (repoLabels.set(repo, []), repoLabels.get(repo)!);
  const ensureLabel = (repo: string, name: string) => void (labelsOf(repo).some((l) => same(l, name)) || labelsOf(repo).push(name));
  const asJson = (i: FakeIssue, full: boolean) => ({
    id: i.id,
    number: i.number,
    title: i.title,
    body: i.body,
    state: i.state,
    state_reason: i.state_reason,
    html_url: `https://github.com/${i.repo}/issues/${i.number}`,
    repository_url: `https://api.github.com/repos/${i.movedTo ?? i.repo}`,
    labels: i.labels.map((name) => ({ name })),
    assignees: i.assignees.map((login) => ({ login })),
    ...(i.pr && { pull_request: { url: "https://api.github.com/pulls/1" } }),
    ...(full && { body_html: i.html ?? "" }),
  });
  const page = <T>(items: T[], query: URLSearchParams) => {
    const size = Number(query.get("per_page") ?? 30);
    const at = (Number(query.get("page") ?? 1) - 1) * size;
    return items.slice(at, at + size);
  };

  const request: RepoRequest = async (repo, method, path, options = {}) => {
    requests.push(`${method} ${path}`);
    const answer = (status: number, json: unknown) => {
      if (status >= 400 && !(options.allow ?? []).includes(status)) throw new GitHubError(`GitHub ${method} ${path} answered ${status}`, status);
      return { status, json };
    };
    const url = new URL(path, "https://api.github.com");
    const [, owner, name, ...rest] = url.pathname.split("/").slice(1);
    assert.equal(`${owner}/${name}`, repo, "a request goes to the repo it is made for");
    if (failing.has(repo)) return answer(500, {});
    const body = (options.body ?? {}) as Record<string, unknown>;
    const issue = rest[1] ? issues.find((i) => i.repo === repo && i.number === Number(rest[1]) && !i.deleted) : undefined;
    if (rest[0] === "labels" && method === "POST") {
      if (labelsOf(repo).some((l) => same(l, String(body.name)))) return answer(422, { message: "Validation Failed", errors: [{ code: "already_exists" }] });
      labelsOf(repo).push(String(body.name));
      return answer(201, { name: body.name });
    }
    if (rest[0] !== "issues") throw new Error(`the fake has no ${method} ${path}`);
    if (rest.length === 1 && method === "GET") {
      const state = url.searchParams.get("state") ?? "open";
      const wanted = (url.searchParams.get("labels") ?? "").split(",").filter(Boolean);
      const listed = issues
        .filter((i) => i.repo === repo && !i.deleted && (state === "all" || i.state === state) && wanted.every((w) => i.labels.some((l) => same(l, w))))
        .sort((a, b) => (url.searchParams.get("direction") === "desc" ? b.number - a.number : a.number - b.number));
      return answer(200, page(listed, url.searchParams).map((i) => asJson(i, false)));
    }
    if (rest.length === 1 && method === "POST") {
      const labels = (body.labels as string[]) ?? [];
      for (const label of labels) ensureLabel(repo, label);
      const number = Math.max(0, ...issues.filter((i) => i.repo === repo).map((i) => i.number)) + 1;
      const created: FakeIssue = { id: nextId++, number, repo, title: String(body.title), body: String(body.body), state: "open", state_reason: null, labels, assignees: [] };
      issues.push(created);
      return answer(201, asJson(created, false));
    }
    if (!issue) return answer(404, { message: "Not Found" });
    if (rest.length === 2 && method === "GET") return answer(200, asJson(issue, options.accept === "application/vnd.github.full+json"));
    if (rest.length === 2 && method === "PATCH") {
      issue.state = body.state as FakeIssue["state"];
      issue.state_reason = (body.state_reason as string | undefined) ?? (issue.state === "open" ? "reopened" : "completed");
      return answer(200, asJson(issue, false));
    }
    if (rest[2] === "comments" && method === "GET") return answer(200, page(comments.get(issue.id) ?? [], url.searchParams));
    if (rest[2] === "comments" && method === "POST") {
      const posted = { id: nextId++, body: String(body.body), created_at: now(), user: APP };
      comments.set(issue.id, [...(comments.get(issue.id) ?? []), posted]);
      return answer(201, posted);
    }
    if (rest[2] === "labels" && method === "POST") {
      for (const label of body.labels as string[]) {
        ensureLabel(repo, label);
        if (!issue.labels.some((l) => same(l, label))) issue.labels.push(label);
      }
      return answer(200, issue.labels.map((n) => ({ name: n })));
    }
    if (rest[2] === "labels" && method === "DELETE") {
      const label = decodeURIComponent(rest[3]!);
      if (!issue.labels.some((l) => same(l, label))) return answer(404, { message: "Label does not exist" });
      issue.labels = issue.labels.filter((l) => !same(l, label));
      return answer(200, []);
    }
    throw new Error(`the fake has no ${method} ${path}`);
  };

  const add = (fields: Partial<FakeIssue> & Pick<FakeIssue, "repo" | "number">) => {
    const created: FakeIssue = { id: nextId++, title: `Issue ${fields.number}`, body: null, state: "open", state_reason: null, labels: [], assignees: [], ...fields };
    issues.push(created);
    return created;
  };
  const comment = (issue: FakeIssue, body: string, user = ALICE) =>
    comments.set(issue.id, [...(comments.get(issue.id) ?? []), { id: nextId++, body, created_at: now(), user }]);
  const commentsOn = (issue: FakeIssue) => comments.get(issue.id) ?? [];
  return { request, add, comment, commentsOn, issues, requests, failing, repoLabels };
}

const repoRow = (repo: string, over: Partial<RepoSettingsRow> = {}): RepoSettingsRow => ({
  repo,
  display_name: null,
  is_default: false,
  enabled: true,
  provider: null,
  effort: null,
  execution: null,
  autonomy: "off",
  protected_paths: null,
  max_changed_lines: null,
  require_bugbot: true,
  key_prefix: null,
  queue_when_unblocked: false,
  require_brief: false,
  onboarding_state: null,
  onboarding_detail: null,
  onboarding_started_at: null,
  onboarding_at: null,
  updated_at: new Date(),
  updated_by: "test",
  ...over,
});
const registry = [
  repoRow(A, { key_prefix: "CMP", is_default: true }),
  repoRow(B, { onboarding_state: "ready" }),
  repoRow(ONBOARDING, { onboarding_state: "analyzing" }),
  repoRow(OFF, { enabled: false }),
];

/** The jobs table as the adapter sees it: each stage it records, and the jobs it can look up. */
function fakeJobs() {
  const recorded: { id: string; stage: string; touched: boolean }[] = [];
  const rows: { externalId: string; key: string; writeback: Job<"github">["writeback"]; stage: Job["stage"] }[] = [];
  const store: GithubJobs = {
    find: async (by) => {
      const row = rows.find((r) => ("key" in by ? r.key === by.key : r.externalId === by.externalId));
      return row && { writeback: row.writeback, stage: row.stage };
    },
    recordStage: async (id, stage, at) => void recorded.push({ id, stage, touched: at !== undefined }),
  };
  return { store, recorded, rows };
}

function harness(over: Partial<GithubDeps> = {}) {
  const gh = fakeGithub();
  const jobs = fakeJobs();
  const deps: GithubDeps = {
    request: gh.request,
    token: async (repo) => `token-for-${repo}`,
    fetch: async () => {
      throw new Error("no image fetch expected");
    },
    registry: async () => registry,
    jobs: jobs.store,
    label: "factory",
    attachmentsDir: "/nonexistent",
    ...over,
  };
  return { gh, jobs, adapter: createGithubAdapter(() => deps) };
}

const jobOf = (issue: FakeIssue, over: Record<string, unknown> = {}) =>
  ({
    id: `github:${issue.id}`,
    source: "github",
    external_id: String(issue.id),
    key: issueKey(issue.repo, issue.repo === A ? "CMP" : null, issue.number),
    title: issue.title,
    url: `https://github.com/${issue.repo}/issues/${issue.number}`,
    repo: issue.repo,
    attempt: 1,
    stage: "queued",
    stage_event_id: null,
    stage_summary: null,
    question: null,
    pr_url: null,
    merge_assessment: null,
    delivered_reply_ids: [],
    writeback: { kind: "github", repo: issue.repo, number: issue.number, issueId: issue.id },
    source_state: { repo: issue.repo, state: issue.state, labels: [...issue.labels], stage: null },
    ...over,
  }) as unknown as Job<"github">;

const markers = (body: string) => [...body.matchAll(/<!-- instelit:([^ ]+) -->/g)].map((m) => m[1]);

// The source is shipped: registered beside Linear, with GitHub as its label.
assert.ok(isJobSource("github") && SOURCES.github.source === "github");
assert.equal(SOURCES.github.describe({ key: "CMP-42" }), "GitHub issue CMP-42");
assert.equal(SOURCES.github.webhook, undefined, "App deliveries reach it through appIntent; a webhook of its own would lose /webhooks/github to the App's route");

// Keys: the repo's prefix, else GH and the repo's name.
assert.equal(issueKey(A, "CMP", 42), "CMP-42");
assert.equal(issueKey("acme/Web.App", null, 7), "GH-web-app-7");
assert.equal(issueKey(`acme/${"x".repeat(70)}`, null, 1), `GH-${"x".repeat(70)}-1`, "a name too long for a key still yields a draft, which the claim reports");

// Intake: open issues with the factory label, in enabled repos that are onboarded or predate onboarding.
{
  const { gh, adapter } = harness();
  const wanted = gh.add({ repo: A, number: 42, title: "Count items", body: "Show the count.\n\n<!-- instelit:panel-job:r1 -->", labels: ["factory", "bug"], assignees: ["alice"] });
  gh.add({ repo: A, number: 43, labels: ["factory", "stage:triage"] });
  gh.add({ repo: A, number: 44, labels: ["factory"], pr: true });
  gh.add({ repo: A, number: 45, labels: ["bug"] });
  gh.add({ repo: A, number: 46, labels: ["factory"], state: "closed", state_reason: "completed" });
  const cased = gh.add({ repo: B, number: 7, labels: ["Factory", "Runs on: Cloud"] });
  gh.add({ repo: ONBOARDING, number: 1, labels: ["factory"] });
  gh.add({ repo: OFF, number: 1, labels: ["factory"] });
  const drafts = await adapter.ready();
  assert.deepEqual(drafts, [
    {
      externalId: String(wanted.id),
      key: "CMP-42",
      title: "Count items",
      url: `https://github.com/${A}/issues/42`,
      description: "Show the count.",
      writeback: { kind: "github", repo: A, number: 42, issueId: wanted.id },
      sourceState: { repo: A, state: "open", labels: ["factory", "bug"], stage: null },
      assignee: { githubLogin: "alice", name: null },
    },
    {
      externalId: String(cased.id),
      key: "GH-web-app-7",
      title: "Issue 7",
      url: `https://github.com/${B}/issues/7`,
      description: null,
      writeback: { kind: "github", repo: B, number: 7, issueId: cased.id },
      sourceState: { repo: B, state: "open", labels: ["Factory", "Runs on: Cloud"], stage: null },
      assignee: null,
    },
  ], "a claimed issue, a pull request, an unlabeled and a closed issue are left out");
  assert.ok(!gh.requests.some((r) => r.includes(ONBOARDING) || r.includes(OFF)), "a repo still onboarding or disabled is never read");

  gh.failing.add(B);
  assert.deepEqual((await adapter.ready()).map((d) => d.key), ["CMP-42"], "a repo the App cannot read does not hold back the others");
  gh.failing.add(A);
  await assert.rejects(adapter.ready(), /could not list issues in acme\/compusud: .*500; acme\/web-app/, "with none readable, the claim hears why");
}

// Claim and stage write-backs: one label per stage, one comment per stage event, however often replayed.
{
  const { gh, jobs, adapter } = harness();
  const issue = gh.add({ repo: A, number: 42, labels: ["factory", "bug"] });
  const job = jobOf(issue);
  await adapter.announceClaim(job);
  await adapter.announceClaim(job);
  assert.deepEqual(issue.labels, ["factory", "bug", "stage:claimed"]);
  assert.deepEqual(gh.commentsOn(issue).map((c) => [c.body, c.user.login]), [["Picked up by Instelit.\n\n<!-- instelit:claim -->", "instelit[bot]"]], "a replayed claim posts nothing twice");
  assert.deepEqual(jobs.recorded, [{ id: job.id, stage: "claimed", touched: true }, { id: job.id, stage: "claimed", touched: true }]);
  const before = gh.requests.length;
  await adapter.announceClaim(jobOf(issue, { source_state: { ...job.source_state, stage: "claimed" } }));
  assert.equal(gh.requests.length, before, "an announced claim reads nothing");

  const at = (stage: string, eventId: string, over: Record<string, unknown> = {}) =>
    adapter.writeBack(jobOf(issue, { stage, stage_event_id: eventId, ...over }), { stage: stage as Job["stage"], eventId });
  assert.equal(await at("triage", "e-1", { stage_summary: "Reading the list view." }), true);
  assert.equal(await at("triage", "e-1", { stage_summary: "Reading the list view." }), true, "a replay converges");
  assert.deepEqual(issue.labels, ["factory", "bug", "stage:triage"], "the stage label replaces the last one");
  await at("waiting", "e-2", { question: "Count archived items too?" });
  await at("pr", "e-3", { pr_url: `https://github.com/${A}/pull/9`, stage_summary: "Added the count.", merge_assessment: { assumptions: ["Archived items are left out."] } });
  await at("pr", "e-3", { pr_url: `https://github.com/${A}/pull/9` });
  const posted = gh.commentsOn(issue).map((c) => c.body);
  assert.deepEqual(posted.map(markers), [["claim"], ["stage:e-1"], ["stage:e-2"], ["stage:e-3"]], "one comment per stage event");
  assert.equal(posted[1], "Instelit is triaging: Reading the list view.\n\n<!-- instelit:stage:e-1 -->");
  assert.match(posted[2]!, /^Instelit stopped and needs an answer before it can continue:\n\nCount archived items too\?/);
  assert.match(posted[3]!, /^Instelit has a pull request ready for review: https:\/\/github\.com\/acme\/compusud\/pull\/9\n\nAdded the count\.\n\n\*\*Assumptions I made\*\*\n\n- Archived items are left out\./);
  assert.deepEqual(issue.labels, ["factory", "bug", "stage:pr"]);

  await at("failed", "e-4", { attempt: 1, stage_summary: "The build is broken." });
  assert.deepEqual(issue.labels, ["bug", "factory-failed"], "a failure leaves the intake and marks the issue failed");
  assert.match(gh.commentsOn(issue).at(-1)!.body, /^Instelit gave up on this issue \(attempt 1\): The build is broken\.\n\nAdd the `factory` label again to retry\./);

  // A retry: the label comes back, and the second attempt's claim drops the failure mark.
  issue.labels.push("factory");
  await adapter.announceClaim(jobOf(issue, { attempt: 2, key: "CMP-42" }));
  assert.deepEqual(issue.labels, ["bug", "factory", "stage:claimed"]);
  assert.equal(gh.commentsOn(issue).at(-1)!.body, "Picked up by Instelit again (attempt 2, branch factory/CMP-42-a2).\n\n<!-- instelit:claim:2 -->");

  await at("merged", "e-5", { pr_url: `https://github.com/${A}/pull/9` });
  await at("merged", "e-5", { pr_url: `https://github.com/${A}/pull/9` });
  assert.deepEqual([issue.state, issue.state_reason, issue.labels], ["closed", "completed", ["bug", "factory", "stage:merged"]], "a merge closes the issue as completed");
  assert.equal(gh.requests.filter((r) => r.startsWith("PATCH")).length, 1, "once");
  assert.deepEqual(jobs.recorded.slice(2).map((r) => r.stage), ["triage", "triage", "waiting", "pr", "pr", "failed", "claimed", "merged", "merged"]);

  issue.deleted = true;
  await assert.rejects(at("pr", "e-6"), SourceGoneError, "a deleted issue gives up the write-back");
}

// A wait for the usage limit writes nothing back, and a late PR on a failed issue makes it the factory's again.
{
  const { gh, jobs, adapter } = harness();
  const issue = gh.add({ repo: A, number: 43, labels: ["bug", "stage:implementing"] });
  const limit = { resetsAt: new Date().toISOString(), stage: "implementing", eventId: "u-1", notice: "limit" };
  const before = gh.requests.length;
  const limited = jobOf(issue, { stage: "waiting", stage_event_id: "u-1", question: "limit", usage_limit: limit });
  assert.equal(await adapter.writeBack(limited, { stage: "waiting", eventId: "u-1" }), false, "a wait for the usage limit asks nobody");
  assert.equal(gh.requests.length, before, "and sends nothing to GitHub");

  issue.labels.splice(0, issue.labels.length, "bug", "factory-failed");
  const adopted = jobOf(issue, { stage: "pr", stage_event_id: "a-1", pr_url: `https://github.com/${A}/pull/12` });
  assert.equal(await adapter.writeBack(adopted, { stage: "pr", eventId: "a-1" }), true);
  assert.deepEqual([...issue.labels].sort(), ["bug", "factory", "stage:pr"], "an adopted PR restores the factory label and drops the failure mark");
  jobs.rows.push({ externalId: adopted.external_id, key: adopted.key, writeback: adopted.writeback, stage: adopted.stage });
  assert.deepEqual(await adapter.stopWanted([adopted]), [], "so the stop check leaves the adopted job alone");
}

// Replies: people's comments after the question, and the panel's answers posted as the App.
{
  const comment = (id: number, body: string, bot = false) => ({ id: String(id), body, createdAt: `2026-12-01T00:00:${String(id).padStart(2, "0")}Z`, bot });
  const waiting = { stage_event_id: "e-2", question: null, delivered_reply_ids: ["14"] };
  const thread = [
    comment(10, "Picked up by Instelit.\n\n<!-- instelit:claim -->", true),
    comment(11, "Early thought from a person"),
    comment(12, "Instelit stopped and needs an answer:\n\nCount archived items?\n\n<!-- instelit:stage:e-2 -->", true),
    comment(13, "Yes, count them."),
    comment(14, "Already delivered."),
    comment(15, "Bumping dependencies.", true),
    comment(16, "Leave drafts out.\n\n<!-- instelit:answer:req-1 -->", true),
    comment(17, "Quoted <!-- instelit:note:x --> by hand"),
  ];
  assert.deepEqual(planGithubResume(waiting, { state: "open", comments: [...thread].reverse() }), {
    kind: "resume",
    question: "Instelit stopped and needs an answer:\n\nCount archived items?",
    replies: [
      { id: "13", body: "Yes, count them.", createdAt: thread[3]!.createdAt },
      { id: "16", body: "Leave drafts out.", createdAt: thread[6]!.createdAt },
    ],
    answer: "Yes, count them.\n\nLeave drafts out.",
  }, "other bots, delivered replies, marked comments and comments before the question are not replies");
  assert.deepEqual(planGithubResume(waiting, { state: "closed", comments: thread }), { kind: "close", state: "closed" });
  assert.deepEqual(planGithubResume({ ...waiting, stage_event_id: null }, { state: "open", comments: thread }), { kind: "wait" });
  assert.deepEqual(planGithubResume({ ...waiting, stage_event_id: "e-9" }, { state: "open", comments: thread }), { kind: "wait" }, "no reply before the question is on the issue");
  assert.deepEqual(planGithubResume({ ...waiting, delivered_reply_ids: ["13", "14", "16"] }, { state: "open", comments: thread }), { kind: "wait" });

  // The same through the adapter: the question it wrote, a person's reply, and the panel's answer.
  const { gh, adapter } = harness();
  const issue = gh.add({ repo: A, number: 50, labels: ["factory", "stage:claimed"] });
  const job = jobOf(issue, { stage: "waiting", stage_event_id: "w-1", question: "Which page?" });
  await adapter.writeBack(job, { stage: "waiting", eventId: "w-1" });
  assert.deepEqual(await adapter.replies(job), { kind: "wait" });
  gh.comment(issue, "The list page.");
  await adapter.reply(job, "req-9", "And the board.");
  await adapter.reply(job, "req-9", "And the board.");
  const plan = await adapter.replies(job);
  assert.equal(plan.kind === "resume" && plan.answer, "The list page.\n\nAnd the board.", "a panel answer posted twice counts once");
  await adapter.acknowledgeReplies(job, plan.kind === "resume" ? plan.replies.map((r) => r.id) : []);
  await adapter.acknowledgeReplies(job, plan.kind === "resume" ? plan.replies.map((r) => r.id) : []);
  assert.equal(gh.commentsOn(issue).filter((c) => c.body.startsWith("Answer received, resuming.")).length, 1);
  issue.deleted = true;
  assert.deepEqual(await adapter.replies(job), { kind: "close", state: "deleted" });
}

// Stops: the label removed, the issue closed, deleted or transferred; a merge's own close is not one.
{
  const { gh, jobs, adapter } = harness();
  const labeled = gh.add({ repo: A, number: 60, labels: ["factory", "stage:implementing"] });
  const unlabeled = gh.add({ repo: A, number: 61, labels: ["stage:implementing", "bug"] });
  const closed = gh.add({ repo: A, number: 62, labels: ["factory", "stage:implementing"], state: "closed", state_reason: "not_planned" });
  const deleted = gh.add({ repo: A, number: 63, labels: ["factory"], deleted: true });
  const moved = gh.add({ repo: A, number: 64, labels: ["factory"], movedTo: "other/repo" });
  const mergedPr = gh.add({ repo: A, number: 65, labels: ["factory", "stage:pr"], state: "closed", state_reason: "completed" });
  const declinedPr = gh.add({ repo: A, number: 66, labels: ["factory", "stage:pr"], state: "closed", state_reason: "not_planned" });
  const all = [labeled, unlabeled, closed, deleted, moved, mergedPr, declinedPr];
  const stageOf = (i: FakeIssue) => (i.labels.includes("stage:pr") ? "pr" : "implementing");
  const open = all.map((i) => jobOf(i, { stage: stageOf(i) }));
  for (const job of open) jobs.rows.push({ externalId: job.external_id, key: job.key, writeback: job.writeback, stage: job.stage });
  assert.deepEqual((await adapter.stopWanted(open)).map((w) => [w.job.key, w.reason]), [
    ["CMP-61", "the factory label was removed on GitHub"],
    ["CMP-62", "the issue was closed on GitHub"],
    ["CMP-63", "the issue was deleted or transferred on GitHub"],
    ["CMP-64", "the issue was deleted or transferred on GitHub"],
    ["CMP-66", "the issue was closed on GitHub"],
  ]);
  const check = (i: FakeIssue, detail = "x") => adapter.confirmStop(String(i.id), detail);
  assert.deepEqual(await check(labeled), { stop: false }, "an unrelated change does not stop a run");
  assert.deepEqual(await check(mergedPr), { stop: false });
  assert.deepEqual(await check(unlabeled), { stop: true, reopen: true });
  assert.deepEqual(await check(closed), { stop: true, reopen: true }, "a closed issue loses its stage label too");
  assert.deepEqual(await check(deleted), { stop: true, reopen: false });
  const before = gh.requests.length;
  assert.deepEqual(await check(moved, "the issue was deleted or transferred on GitHub"), { stop: true, reopen: false });
  assert.deepEqual(await adapter.confirmStop("999999", "x"), { stop: true, reopen: false }, "an issue no job has is no run to keep");
  assert.equal(gh.requests.length, before, "neither needs a look at GitHub");

  await adapter.reopen(jobOf(unlabeled));
  assert.deepEqual(unlabeled.labels, ["bug"], "reopen drops the stage label only");
  await adapter.reopen(jobOf(deleted));

  await adapter.requeue(jobOf(closed));
  assert.deepEqual([closed.state, closed.labels], ["open", ["factory"]], "requeue puts the issue back where the label would");
  await assert.rejects(adapter.requeue(jobOf(deleted)), SourceGoneError);
  assert.deepEqual(await adapter.labels(jobOf(labeled)), ["factory", "stage:implementing"]);
}

// Overrides: Harness and Runs on labels by group prefix; the repository is the issue's own.
assert.deepEqual(githubOverrides({ repo: B, state: "open", labels: ["Harness: Codex", "runs on: Cloud", "bug", "Repository: shop", "Harness:Claude"] }), {
  harness: ["Codex"],
  runsOn: ["Cloud"],
  repository: [B],
});

// The App's deliveries.
{
  const env = {};
  const issue = (over: Record<string, unknown> = {}) => ({ id: 77, number: 5, state: "open", labels: [{ name: "Factory" }], ...over });
  const intent = (event: string, body: unknown, e: Record<string, string> = env) => githubIssueIntent(event, body, e);
  assert.deepEqual(intent("issues", { action: "labeled", label: { name: "factory" }, issue: issue() }), { kind: "claim", jobId: "github:77" });
  assert.equal(intent("issues", { action: "labeled", label: { name: "bug" }, issue: issue() }), null, "another label claims nothing");
  assert.equal(intent("issues", { action: "labeled", label: { name: "factory" }, issue: issue({ state: "closed" }) }), null);
  assert.deepEqual(intent("issues", { action: "reopened", issue: issue() }), { kind: "claim", jobId: "github:77" });
  assert.equal(intent("issues", { action: "reopened", issue: issue({ labels: [] }) }), null);
  assert.deepEqual(intent("issues", { action: "unlabeled", label: { name: "factory" }, issue: issue({ labels: [] }) }), { kind: "stop", jobId: "github:77", detail: "the factory label was removed on GitHub" });
  assert.equal(intent("issues", { action: "unlabeled", label: { name: "stage:pr" }, issue: issue() }), null, "the factory's own label swaps stop nothing");
  assert.deepEqual(intent("issues", { action: "closed", issue: issue({ state: "closed" }) }), { kind: "stop", jobId: "github:77", detail: "the issue was closed on GitHub" });
  for (const action of ["deleted", "transferred"]) {
    assert.deepEqual(intent("issues", { action, issue: issue() }), { kind: "stop", jobId: "github:77", detail: "the issue was deleted or transferred on GitHub" });
  }
  const said = (user: unknown, over: Record<string, unknown> = {}) => intent("issue_comment", { action: "created", issue: issue(over), comment: { user } });
  assert.deepEqual(said({ login: "alice", type: "User" }), { kind: "answer", jobId: "github:77" });
  assert.equal(said({ login: "instelit[bot]", type: "Bot" }), null, "the App's own comments answer nothing; the panel records its answers itself");
  assert.equal(said({ login: "alice", type: "User" }, { pull_request: {} }), null, "a comment on a pull request is no answer");
  assert.equal(said({ login: "alice", type: "User" }, { labels: [] }), null, "nor one on an issue without the factory label");
  assert.equal(intent("issues", { action: "created", installation: { id: 7 } }), null, "a payload of another shape means nothing");
  assert.equal(intent("pull_request", { action: "labeled", issue: issue() }), null);
  assert.deepEqual(intent("issues", { action: "labeled", label: { name: "robot" }, issue: issue({ labels: [{ name: "robot" }] }) }, { FACTORY_LABEL: "robot" }), { kind: "claim", jobId: "github:77" }, "FACTORY_LABEL renames the label");
}

// The PR line that closes the issue.
{
  const { adapter } = harness();
  const issue: FakeIssue = { id: 1, number: 42, repo: A, title: "t", body: null, state: "open", state_reason: null, labels: [], assignees: [] };
  assert.equal(adapter.closingReference(jobOf(issue)), "Closes #42");
  assert.equal(adapter.closingReference(jobOf(issue, { repo: B })), "Closes acme/compusud#42", "a PR in another repo names the issue's repo");
}

// Filing from the panel: in the picked repo, else the default; one issue per request.
{
  const { gh, adapter } = harness();
  const draft = {
    requestId: "req-1",
    title: "Show the count",
    description: "Count the items.",
    labels: [{ group: "Repository", name: "web-app" }, { group: "Harness", name: "Codex" }, { group: "Runs on", name: "Cloud" }],
    tags: ["review"],
    repo: B,
  };
  const filed = await adapter.file(draft);
  assert.deepEqual(filed, { key: "GH-web-app-1", url: `https://github.com/${B}/issues/1` });
  const created = gh.issues.find((i) => i.repo === B)!;
  assert.deepEqual(created.labels, ["factory", "review", "Harness: Codex", "Runs on: Cloud"], "with the factory label and the overrides as labels; the repo is the issue's own");
  assert.deepEqual(markers(created.body!), ["panel-job:req-1"]);
  assert.deepEqual(await adapter.file(draft), filed, "a second submit finds the first issue");
  assert.equal(gh.issues.length, 1);
  assert.deepEqual(await adapter.file({ ...draft, requestId: "req-2", repo: undefined }), { key: "CMP-1", url: `https://github.com/${A}/issues/1` }, "without a repo, the default's prefix keys it");
}

// Label sync: Harness and Runs on children as labels in each repo the factory reads, added once.
{
  const { gh, adapter } = harness();
  const groups = [{ group: "Harness", children: ["Codex"] }, { group: "Runs on", children: ["Local", "Cloud"] }, { group: "Repository", children: ["web-app"] }];
  const first = await adapter.syncLabelGroups(groups);
  assert.deepEqual(first, {
    team: "GitHub",
    created: [`${A}: Harness: Codex`, `${A}: Runs on: Local`, `${A}: Runs on: Cloud`, `${B}: Harness: Codex`, `${B}: Runs on: Local`, `${B}: Runs on: Cloud`],
    problems: [],
  });
  assert.deepEqual(await adapter.syncLabelGroups(groups), { team: "GitHub", created: [], problems: [] }, "a second sync creates nothing");
  gh.failing.add(B);
  assert.match((await adapter.syncLabelGroups(groups)).problems.join(), /^Could not add labels in acme\/web-app: /);
}

// Images: a private image through its signed URL, one the body lacks through the installation token.
{
  const dir = mkdtempSync(join(tmpdir(), "github-images-"));
  const fetched: { url: string; auth: string | null }[] = [];
  const png = (status = 200) => new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), { status, headers: { "content-type": "image/png" } });
  const upload = (id: string) => `https://github.com/user-attachments/assets/${id}`;
  const signed = "https://private-user-images.githubusercontent.com/1/2-abc.png?jwt=x&y=1";
  try {
    const { gh, jobs, adapter } = harness({
      attachmentsDir: dir,
      fetch: async (url, init) => {
        fetched.push({ url, auth: new Headers(init?.headers).get("authorization") });
        return url === upload("abc") ? png(404) : png();
      },
    });
    const issue = gh.add({
      repo: A,
      number: 70,
      body: `See ![shot](${upload("abc")}) and ![badge](https://img.shields.io/x.svg)`,
      html: `<p>See <a href="x"><img src="${signed.replace("&", "&amp;")}" alt="shot"></a> and <img src="https://camo.githubusercontent.com/z"></p>`,
    });
    const job = jobOf(issue);
    jobs.rows.push({ externalId: job.external_id, key: job.key, writeback: job.writeback, stage: "queued" });
    const text = `Fix it. ![shot](${upload("abc")})\n\nAnswer: ![more](${upload("def")})`;
    const out = await adapter.localizeImages(job, text);
    assert.deepEqual(fetched, [
      { url: signed, auth: null },
      { url: upload("def"), auth: `Bearer token-for-${A}` },
    ], "the body's image goes through its signed URL, an image from a reply through the token");
    assert.equal(readdirSync(join(dir, job.key)).length, 2);
    assert.ok(!out.includes("user-attachments"), "the links point at the saved files");
    assert.match(out, /## Images\n\nThis text refers to 2 images/);
    assert.equal(await adapter.localizeImages(job, "No images here."), "No images here.");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

console.log("github source regressions passed");
