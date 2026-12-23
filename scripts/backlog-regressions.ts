import "./test-guard";
import assert from "node:assert/strict";
import { eq, inArray, like } from "drizzle-orm";
import type { BacklogIssueRow, JobRow, RepoSettingsRow } from "../db/schema";
import type { Blocker } from "../lib/backlog";
import type { BacklogDraft, Job } from "../lib/sources/types";

// The backlog: Linear's mapping against a faked API, the kinds, the inbox and notifications built
// on them, the runner's refresh, and Queue and Mark done from the panel to the source.

const OWNER = "owner@example.com";
process.env.FACTORY_OWNER_EMAILS = OWNER;

const { db } = await import("../db/client");
const { backlogIssues, intents, jobs, people } = await import("../db/schema");
const { linearJob } = await import("./fixtures");
const { factorySchema } = await import("../lib/config");
const { createLinearAdapter, linearOverrides } = await import("../lib/sources/linear");
const { parseJob, SOURCES } = await import("../lib/sources");
const { backlogKind, kindSince, ownerTasks } = await import("../lib/backlog");
const { INBOX_ACTIONS, inboxItems, inboxKind, inboxReason, itemHref, itemId } = await import("../lib/inbox");
const inbox = await import("../lib/inbox-actions");
const { describeOutcome } = await import("../lib/intent-state");
const { issueEvents, renderNotice, routeEvent } = await import("../lib/notify");
const { parseNotificationConfig } = await import("../lib/notifications");
const { archiveIssue, completeBlocker, queueIssue, refreshBacklog } = await import("../runner/backlog");
const { INTENT_KINDS } = await import("../lib/intent-kinds");
const { archiveComment } = await import("../lib/digest");

const stamp = Date.now() % 1_000_000;
const ns = `blg${stamp}`;
const person = (name: string) => ({ linearUserId: `${ns}-${name}`, email: `${name}-${ns}@example.com`, name });
const blocker = (key: string, over: Partial<Blocker> = {}): Blocker => ({
  externalId: `${ns}-${key}`,
  key,
  title: `Task ${key}`,
  url: `https://linear.app/x/issue/${key}`,
  state: "Todo",
  done: false,
  assignee: null,
  factory: false,
  ...over,
});
const done = (key: string) => blocker(key, { done: true, state: "Done" });
const ownerTask = (key: string) => blocker(key, { assignee: person("ana") });
/** A jobs row as the database returns it, nullable columns null. */
const jobRow = (key: string, over: Partial<JobRow>) =>
  ({
    attempt: 1,
    responsible_id: null,
    session_id: null,
    stage_event_id: null,
    question: null,
    stage_summary: null,
    pr_url: null,
    merge_decision: null,
    dismissed_at: null,
    stop: null,
    execution: null,
    usage_limit: null,
    ...linearJob(key, key, over),
  }) as JobRow;

// --- the kinds
assert.equal(backlogKind([]), null, "nothing blocks it: Backlog page only");
assert.equal(backlogKind([done("D-1"), blocker("D-2", { done: true, state: "Canceled" })]), "ready", "every blocker closed");
assert.equal(backlogKind([done("D-1"), ownerTask("D-2")]), "needs_you", "only owner tasks are open");
assert.equal(backlogKind([ownerTask("D-1"), blocker("D-2")]), "blocked", "an open blocker nobody is assigned");
assert.equal(backlogKind([ownerTask("D-1"), blocker("D-2", { assignee: person("bo"), factory: true })]), "blocked", "an open blocker the factory works");
assert.deepEqual(ownerTasks([done("D-1"), ownerTask("D-2"), blocker("D-3")]).map((b) => b.key), ["D-2"]);
const t0 = new Date("2026-12-01T10:00:00Z");
const t1 = new Date("2026-12-01T11:00:00Z");
assert.equal(kindSince(undefined, "ready", t1), t1, "entering ready stamps now");
assert.equal(kindSince({ kind: "ready", at: t0 }, "ready", t1), t0, "staying ready keeps the stamp");
assert.equal(kindSince({ kind: "needs_you", at: t0 }, "ready", t1), t1, "switching kinds is a new entry");
assert.equal(kindSince({ kind: "ready", at: t0 }, "blocked", t1), null, "outside the inbox kinds there is none");
assert.equal(kindSince({ kind: "ready", at: t0 }, null, t1), null);

// --- Linear: the backlog read, queue and complete, through the adapter with its client faked
// (scripts/linear-regressions.ts reads the pages and parses the answers)
const calls: unknown[][] = [];
const issueNode = (id: string, identifier: string, over: Record<string, unknown> = {}) => ({
  id,
  identifier,
  title: `Issue ${identifier}`,
  url: `https://linear.app/x/issue/${identifier}`,
  state: { name: "Backlog", type: "backlog" },
  labels: { nodes: [{ name: "shop", parent: { name: "Repository" } }, { name: "Feature", parent: null }] },
  assignee: null,
  inverseRelations: { nodes: [] },
  ...over,
});
const relation = (type: string, id: string, identifier: string, state: { name: string; type: string }, labels: string[], assignee: unknown = null) => ({
  type,
  issue: { id, identifier, title: `Blocker ${identifier}`, url: `https://linear.app/x/issue/${identifier}`, state, assignee, labels: { nodes: labels.map((name) => ({ name })) } },
});
const backlogNodes = [
  issueNode("i1", "FAC-1", {
    assignee: { id: "u-ana", name: "Ana", email: "ana@example.com" },
    inverseRelations: {
      nodes: [
        relation("blocks", "b1", "FAC-10", { name: "Done", type: "completed" }, ["factory"]),
        relation("blocks", "b2", "OPS-3", { name: "In Progress", type: "started" }, [], { id: "u-bo", name: "Bo", email: null }),
        relation("related", "b3", "FAC-11", { name: "Todo", type: "unstarted" }, []),
      ],
    },
  }),
  // Queued already: the intake's, not the backlog's.
  issueNode("i2", "FAC-2", { state: { name: "Todo", type: "unstarted" }, labels: { nodes: [{ name: "Factory", parent: null }] } }),
  issueNode("i3", "FAC-3", { state: { name: "Todo", type: "unstarted" } }),
];
const workflow = [
  { id: "s-review", name: "Review", type: "started", position: 2 },
  { id: "s-shipped", name: "Shipped", type: "completed", position: 4 },
  { id: "s-done", name: "Done", type: "completed", position: 5 },
  { id: "s-dup", name: "Duplicate", type: "canceled", position: 6 },
  { id: "s-canceled", name: "Canceled", type: "canceled", position: 7 },
];
let blockerState = "started";
const recorded =
  <A extends unknown[], T>(name: string, answer: (...args: A) => T) =>
  async (...args: A) => {
    calls.push([name, ...args]);
    return answer(...args);
  };
const fakeClient = {
  backlogIssues: recorded("backlogIssues", () => backlogNodes),
  issueStates: recorded("issueStates", (id: string) => ({ id: `uuid-${id}`, type: blockerState, states: id === "other-team" ? workflow.filter((s) => s.name !== "Done") : workflow })),
  team: recorded("team", () => ({ id: "T1", states: [{ id: "s-todo", name: "Todo", type: "unstarted" }] })),
  labelsOf: recorded("labelsOf", () => [{ id: "l-bug", name: "bug" }]),
  labelId: recorded("labelId", () => "l-factory"),
  update: recorded("update", () => undefined),
  comment: recorded("comment", () => true),
};
const adapter = createLinearAdapter(() => ({ client: fakeClient as never, db, limits: factorySchema.parse({}) }));
const updates = () => calls.filter(([name]) => name === "update").map(([, ...args]) => args);

const drafts = await adapter.backlog!();
assert.deepEqual(calls, [["backlogIssues", "FAC"]], "the factory team's backlog");
assert.deepEqual(
  drafts.map((d) => d.key),
  ["FAC-1", "FAC-3"],
  "an unstarted issue with the factory label is queued, not backlog",
);
const [fac1] = drafts;
assert.deepEqual(
  { state: fac1!.state, assignee: fac1!.assignee, overrides: linearOverrides(fac1!.sourceState).repository },
  { state: "Backlog", assignee: { linearUserId: "u-ana", email: "ana@example.com", name: "Ana" }, overrides: ["shop"] },
  "its state, assignee and the labels routing reads",
);
assert.deepEqual(
  fac1!.blockers,
  [
    { externalId: "b1", key: "FAC-10", title: "Blocker FAC-10", url: "https://linear.app/x/issue/FAC-10", state: "Done", done: true, assignee: null, factory: true },
    { externalId: "b2", key: "OPS-3", title: "Blocker OPS-3", url: "https://linear.app/x/issue/OPS-3", state: "In Progress", done: false, assignee: { linearUserId: "u-bo", email: null, name: "Bo" }, factory: false },
  ],
  "blockers are the inverse blocks relations; a related issue is not one",
);
assert.equal(backlogKind(fac1!.blockers), "needs_you");

await adapter.complete!("b2");
await adapter.complete!("other-team");
assert.deepEqual(
  updates(),
  [
    ["b2", { stateId: "s-done" }],
    ["other-team", { stateId: "s-shipped" }],
  ],
  "complete moves the blocker to its own team's Done, else to its first completed state",
);
blockerState = "canceled";
calls.length = 0;
await adapter.complete!("b2");
assert.deepEqual(updates(), [], "a closed blocker is left alone");

await adapter.queue!("i1");
assert.deepEqual(updates(), [["i1", { stateId: "s-todo", addedLabelIds: ["l-factory"], removedLabelIds: [] }]], "queue: Todo with the factory label");

// The digest's Archive: by key, a comment quoting the reason once, then the team's Canceled.
blockerState = "backlog";
calls.length = 0;
await adapter.archive!("FAC-3", { key: "digest-1", body: archiveComment({ reason: "Untouched for 40 days." }) });
const [, , archiveCommentId] = calls.find(([name]) => name === "comment") ?? [];
assert.match(String(archiveCommentId), /^[0-9a-f-]{36}$/, "the comment has a stable id, so a replay posts it once");
assert.deepEqual(
  calls.filter(([name]) => name !== "issueStates"),
  [
    ["comment", "uuid-FAC-3", archiveCommentId, "Archived from the factory digest:\n\n> Untouched for 40 days."],
    ["update", "uuid-FAC-3", { stateId: "s-canceled" }],
  ],
  "archive comments with the digest's reason, then moves the issue to Canceled",
);
blockerState = "canceled";
calls.length = 0;
await adapter.archive!("FAC-3", { key: "digest-1", body: "x" });
assert.deepEqual(calls.filter(([name]) => name !== "issueStates"), [], "a closed issue is left alone");

// A usage-limit wait writes nothing back; any other wait posts its question.
const waiting = parseJob(
  jobRow(`${ns}-wait`, { stage: "waiting", stage_event_id: "e-limit", question: "Which?", usage_limit: { resetsAt: t1.toISOString(), stage: "implementing", eventId: "e-limit", notice: "limit" } }),
) as Job<"linear">;
calls.length = 0;
assert.equal(await adapter.writeBack(waiting, { stage: "waiting", eventId: "e-limit" }), false, "a wait for the usage limit asks nobody");
assert.equal(calls.length, 0, "and sends nothing to Linear");
assert.equal(await adapter.writeBack(waiting, { stage: "waiting", eventId: "e-later" }), true, "a later wait is a question");
assert.deepEqual(calls.map(([name]) => name), ["comment"], "and posts it");

// --- the inbox: jobs and backlog issues in one list
const at = (iso: string) => new Date(iso);
const issueRow = (key: string, blockers: Blocker[], kindAt: Date | null, over: Partial<BacklogIssueRow> = {}): BacklogIssueRow => ({
  id: `linear:${ns}-${key}`,
  source: "linear",
  external_id: `${ns}-${key}`,
  key,
  title: `Issue ${key}`,
  url: `https://linear.app/x/issue/${key}`,
  repo: "ski043/factory-demo",
  state: "Backlog",
  assignee: null,
  blockers,
  responsible_id: null,
  kind_at: kindAt,
  seen_at: at("2026-12-01T12:00:00Z"),
  ...over,
});
const pool = {
  jobs: [
    jobRow("JOB-Q", { stage: "waiting", stage_at: at("2026-12-01T09:00:00Z"), question: "Which?" }),
    jobRow("JOB-H", { stage: "pr", stage_at: at("2026-12-01T09:30:00Z"), pr_url: "https://g/pr/1" }),
    jobRow("JOB-F", { stage: "failed", stage_at: at("2026-12-01T13:00:00Z") }),
    jobRow("JOB-U", { stage: "waiting", stage_at: at("2026-12-01T13:00:00Z"), stage_event_id: "e-u", usage_limit: { resetsAt: t1.toISOString(), stage: "implementing", eventId: "e-u", notice: "limit" } }),
  ],
  issues: [
    issueRow("ISS-R", [done("D-1"), done("D-2")], at("2026-12-01T10:00:00Z")),
    issueRow("ISS-N", [ownerTask("D-3")], at("2026-12-01T11:00:00Z")),
    issueRow("ISS-B", [blocker("D-4")], null),
    issueRow("ISS-P", [], null),
  ],
};
const items = inboxItems(pool.jobs, pool.issues);
assert.deepEqual(
  items.map(itemId),
  ["job:JOB-Q", "issue:ISS-N", "issue:ISS-R", "job:JOB-H", "job:JOB-F"],
  "questions first; Ready and Needs you rank with handovers, newest first; failures last; blocked and unblocked issues stay out",
);
assert.equal(inboxKind(pool.jobs[3]!), null, "a wait for the usage limit is not a question");
assert.equal(inboxKind({ ...pool.jobs[3]!, stage_event_id: "e-later" }), "question", "a later wait is one again");
assert.equal(inboxItems(pool.jobs).length, 3, "jobs alone, as before");
assert.deepEqual([itemHref("issue:ISS-R"), itemHref("job:JOB-Q")], ["/inbox?issue=ISS-R", "/inbox?job=JOB-Q"]);
const reasons = Object.fromEntries(items.map((i) => [itemId(i), inboxReason(i)]));
assert.equal(reasons["issue:ISS-R"], "D-1 and D-2 are done, so it can start.");
assert.equal(reasons["issue:ISS-N"], "Waiting on D-3 (ana).");
assert.deepEqual([INBOX_ACTIONS.ready, INBOX_ACTIONS.needs_you], [["queue"], ["mark_done"]]);

// --- notifications for backlog issues
const events = issueEvents(pool.issues.map((i) => ({ ...i, responsible_id: i.key === "ISS-N" ? "p-ana" : null })));
assert.deepEqual(
  events.map((e) => [e.id, e.kind]),
  [
    [`linear:${ns}-ISS-N:needs_you:2026-12-01T11:00:00.000Z`, "needs_you"],
    [`linear:${ns}-ISS-R:ready:2026-12-01T10:00:00.000Z`, "ready"],
  ],
  "one event per entry into Ready or Needs you",
);
assert.deepEqual(renderNotice(events[1]!, []), {
  title: "🚀 ISS-R · Issue ISS-R",
  body: "Ready to start: D-1 and D-2 are done, so it can start.",
  url: "/inbox?issue=ISS-R",
  tag: events[1]!.id,
  urgent: false,
});
const devices = [
  { id: "d-ana", person_id: "p-ana", scope: "mine" as const, failed_count: 0 },
  { id: "d-bo", person_id: "p-bo", scope: "mine" as const, failed_count: 0 },
];
const on = parseNotificationConfig(null);
const off = parseNotificationConfig({ events: { backlog: false } });
assert.ok(on.events.backlog, "on by default");
assert.deepEqual(routeEvent(events[0]!, devices, () => on, t1).send.map((d) => d.id), ["d-ana"], "an issue goes to its responsible person");
assert.deepEqual(routeEvent(events[1]!, devices, (p) => (p === "p-bo" ? off : on), t1).send.map((d) => d.id), ["d-ana"], "and its switch turns it off");

// --- the refresh against the database
const REPO_A = `${ns}-owner/app`;
const REPO_B = `${ns}-owner/shop`;
const repo = (name: string, over: Partial<RepoSettingsRow> = {}): RepoSettingsRow => ({
  repo: name,
  display_name: null,
  is_default: false,
  enabled: true,
  provider: null,
  effort: null,
  execution: null,
  autonomy: "off",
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
const registry = [repo(REPO_A, { is_default: true }), repo(REPO_B, { queue_when_unblocked: true })];
type Draft = BacklogDraft<"linear">;
const draft = (key: string, blockers: Blocker[], over: Partial<Draft> = {}): Draft => ({
  externalId: `${ns}-${key}`,
  key,
  title: `Issue ${key}`,
  url: `https://linear.app/x/issue/${key}`,
  state: "Backlog",
  sourceState: { state: "Backlog", labels: [], labelGroups: [] },
  assignee: null,
  blockers,
  ...over,
});
const inShop = { sourceState: { state: "Backlog", labels: ["shop"], labelGroups: [{ name: "shop", group: "Repository" }] } };
let offered: Draft[] = [];
const queued: string[] = [];
const completed: string[] = [];
let failRead = false;
// The real adapter with its Linear calls faked, so Queue and Mark done reach it through sourceFor.
const fake = Object.assign(SOURCES.linear, {
  backlog: async () => {
    if (failRead) throw new Error("Linear is down");
    return offered;
  },
  queue: async (id: string) => {
    queued.push(id);
    offered = offered.filter((d) => d.externalId !== id);
  },
  complete: async (id: string) => {
    completed.push(id);
    offered = offered.map((d) => ({ ...d, blockers: d.blockers.map((b) => (b.externalId === id ? { ...b, done: true, state: "Done" } : b)) }));
  },
});
const refresh = (now: Date) => refreshBacklog({ sources: [fake], registry: async () => registry, now });
const rows = async () =>
  Object.fromEntries(
    (await db.select().from(backlogIssues).where(like(backlogIssues.id, `linear:${ns}-%`))).map((r) => [r.key, { repo: r.repo, kind: backlogKind(r.blockers), kind_at: r.kind_at, responsible: r.responsible_id }]),
  );
const personId = `person-${ns}`;
const intentIds: string[] = [];
const ana = person("ana");

try {
  await db.insert(people).values({ id: personId, email: ana.email!, display_name: "ana", linear_user_id: ana.linearUserId, created_at: new Date(), updated_at: new Date() });
  await db.insert(jobs).values([
    linearJob(`${ns}-HELD`, `${ns.toUpperCase()}-HELD-1`, { stage: "implementing" }),
    linearJob(`${ns}-FAILED`, `${ns.toUpperCase()}-FAILED-1`, { stage: "failed" }),
  ]);
  offered = [
    draft("R-1", [done("D-1")]),
    draft("N-1", [ownerTask("D-2")], { assignee: ana }),
    draft("B-1", [blocker("D-3")]),
    draft("P-1", []),
    draft("Q-1", [done("D-4")], inShop),
    draft("HELD", [done("D-5")]),
    draft("FAILED", [done("D-6")], inShop),
  ];

  assert.deepEqual(await refresh(t0), { issues: 5, queued: ["Q-1"] });
  assert.deepEqual(await rows(), {
    "R-1": { repo: REPO_A, kind: "ready", kind_at: t0, responsible: null },
    "N-1": { repo: REPO_A, kind: "needs_you", kind_at: t0, responsible: personId },
    "B-1": { repo: REPO_A, kind: "blocked", kind_at: null, responsible: null },
    "P-1": { repo: REPO_A, kind: null, kind_at: null, responsible: null },
    FAILED: { repo: REPO_B, kind: "ready", kind_at: t0, responsible: null },
  });
  assert.deepEqual(queued, [`${ns}-Q-1`], "only a ready issue of a repo set to queue when unblocked is queued, and never one that had a job");

  // Its last owner task closes and an issue leaves the source: the next refresh follows.
  offered = offered.filter((d) => d.key !== "P-1").map((d) => (d.key === "N-1" ? { ...d, blockers: [{ ...d.blockers[0]!, done: true }] } : d));
  await Promise.all([refresh(t1), refresh(t1)]);
  const second = await rows();
  assert.deepEqual(
    Object.fromEntries(Object.entries(second).map(([key, r]) => [key, [r.kind, r.kind_at?.toISOString() ?? null]])),
    {
      "R-1": ["ready", t0.toISOString()],
      "N-1": ["ready", t1.toISOString()],
      "B-1": ["blocked", null],
      FAILED: ["ready", t0.toISOString()],
    },
    "two runners at once converge: ready keeps its time, a new entry is stamped, a gone issue is deleted",
  );
  const written = await db.select({ key: backlogIssues.key, at: backlogIssues.seen_at }).from(backlogIssues).where(like(backlogIssues.id, `linear:${ns}-%`));
  assert.deepEqual(
    Object.fromEntries(written.map((r) => [r.key, r.at.toISOString()])),
    { "R-1": t0.toISOString(), "N-1": t1.toISOString(), "B-1": t0.toISOString(), FAILED: t0.toISOString() },
    "only the row that changed is written, so an unchanged backlog sends the open panels nothing",
  );

  failRead = true;
  await assert.rejects(refresh(t1), /Linear is down/, "a source that fails says so");
  assert.equal(Object.keys(await rows()).length, 4, "and keeps its rows");
  failRead = false;

  // --- Queue and Mark done from the panel
  const owner = { email: OWNER, emailVerified: true };
  const deps = (user: typeof owner | null = owner) => ({ db, user: async () => user, reply: async () => {}, newJob: {} as never });
  const id = (key: string) => `linear:${ns}-${key}`;
  const rid = crypto.randomUUID();
  assert.deepEqual(await inbox.queueIssue(deps(null), id("R-1"), rid), { ok: false, message: "Only the factory owner can act on the inbox." });
  assert.deepEqual(await inbox.queueIssue(deps(), id("R-1"), "nope"), { ok: false, message: "The request is not valid." });
  assert.deepEqual(await inbox.queueIssue(deps(), id("B-1"), rid), { ok: false, message: "The issue is no longer ready to start." });
  assert.deepEqual(await inbox.queueIssue(deps(), id("GONE"), rid), { ok: false, message: "The issue is no longer in the backlog." });
  const sent = await inbox.queueIssue(deps(), id("R-1"), rid);
  assert.deepEqual(sent, { ok: true, intentId: `panel:queue_issue:${rid}` });
  intentIds.push(`panel:queue_issue:${rid}`);
  assert.deepEqual(await inbox.queueIssue(deps(), id("R-1"), rid), sent, "a double submit records one intent");
  const [intent] = await db.select().from(intents).where(eq(intents.id, `panel:queue_issue:${rid}`));
  assert.deepEqual([intent!.kind, intent!.job_id, JSON.parse(intent!.detail!)], ["queue_issue", null, { actor: OWNER, issueId: id("R-1") }]);
  assert.deepEqual([INTENT_KINDS.queue_issue.route, INTENT_KINDS.complete_blocker.route], ["any", "any"]);

  // B-1's blocker is nobody's, so Mark done is not offered.
  assert.deepEqual(await inbox.markBlockerDone(deps(), id("B-1"), `${ns}-D-3`, crypto.randomUUID()), { ok: false, message: "The issue no longer waits only on your tasks." });

  // --- the runner's handlers
  const refreshNow = () => refresh(t1);
  let claims = 0;
  const claimNothing = async () => void claims++;
  assert.deepEqual(await queueIssue({ actor: OWNER, issueId: id("B-1") }, { claimReady: claimNothing, refresh: refreshNow }), { refused: "B-1 is no longer ready to start; something blocks it again." });
  assert.deepEqual(await queueIssue({ actor: OWNER, issueId: id("R-1") }, { claimReady: claimNothing, refresh: refreshNow }), { queued: "R-1", claimed: false });
  assert.deepEqual([queued.at(-1), claims], [`${ns}-R-1`, 1], "the source queues it, then the claim runs");
  assert.equal((await rows())["R-1"], undefined, "and the refresh takes it out of the backlog");
  assert.deepEqual(await queueIssue({ actor: OWNER, issueId: id("R-1") }), { refused: "The issue is no longer in the backlog." }, "no job took it yet");
  await db.insert(jobs).values(linearJob(`${ns}-R-1`, `${ns.toUpperCase()}-R-1`, { stage: "queued" }));
  assert.deepEqual(await queueIssue({ actor: OWNER, issueId: id("R-1") }), { queued: `${ns.toUpperCase()}-R-1`, claimed: true }, "a replay finds the job the claim made");

  offered.push(draft("N-2", [ownerTask("D-7"), done("D-8")]));
  await refreshNow();
  assert.equal((await rows())["N-2"]!.kind, "needs_you");
  const markRid = crypto.randomUUID();
  assert.deepEqual(await inbox.markBlockerDone(deps(), id("N-2"), `${ns}-D-8`, markRid), { ok: false, message: "That task no longer blocks the issue." });
  assert.deepEqual(await inbox.markBlockerDone(deps(), id("N-2"), `${ns}-D-7`, markRid), { ok: true, intentId: `panel:complete_blocker:${markRid}` });
  intentIds.push(`panel:complete_blocker:${markRid}`);
  assert.deepEqual(await completeBlocker({ actor: OWNER, issueId: id("B-1"), blockerId: `${ns}-D-3` }, { refresh: refreshNow }), { refused: "D-3 is no longer a task of yours blocking B-1." });
  assert.deepEqual(await completeBlocker({ actor: OWNER, issueId: id("N-2"), blockerId: `${ns}-D-7` }, { refresh: refreshNow }), { completed: "D-7", issue: "N-2", ready: true });
  assert.deepEqual(completed, [`${ns}-D-7`]);
  assert.equal((await rows())["N-2"]!.kind, "ready", "marking the last task done makes it ready at once");
  assert.deepEqual(await completeBlocker({ actor: OWNER, issueId: id("N-2"), blockerId: `${ns}-D-7` }, { refresh: refreshNow }), { completed: "D-7", issue: "N-2", ready: true }, "a replay finds it done");
  assert.equal(completed.length, 1, "and closes nothing twice");

  // --- what the owner reads back
  const outcome = (kind: "queue_issue" | "complete_blocker", raw: object) => describeOutcome(kind, JSON.stringify(raw));
  assert.deepEqual(outcome("queue_issue", { queue: { queued: "FAC-1", claimed: true } }), { status: "done", message: "Queued FAC-1. The factory picked it up." });
  assert.deepEqual(outcome("queue_issue", { queue: { queued: "FAC-1", claimed: false } }), { status: "done", message: "Queued FAC-1. The factory picks it up when a runner has room." });
  assert.deepEqual(outcome("complete_blocker", { complete: { completed: "FAC-3", issue: "FAC-1", ready: true } }), { status: "done", message: "Marked FAC-3 done. FAC-1 is ready to start." });
  assert.deepEqual(outcome("complete_blocker", { complete: { refused: "no" } }), { status: "failed", message: "no" });

  // --- the digest's Archive, handled by any runner through the source that writes the digest
  assert.equal(INTENT_KINDS.archive_issue.route, "any");
  const archived: [string, { key: string; body: string }][] = [];
  const archiving = { ...SOURCES.linear, digestIssues: async () => [], archive: async (key: string, note: { key: string; body: string }) => void archived.push([key, note]) };
  const detail = { actor: OWNER, digestId: "d-1", issue: "FAC-7", reason: "Superseded by FAC-9." };
  assert.deepEqual(await archiveIssue(detail, [SOURCES.github, archiving] as never), { archived: "FAC-7" });
  assert.deepEqual(archived, [["FAC-7", { key: "d-1", body: "Archived from the factory digest:\n\n> Superseded by FAC-9." }]]);
  assert.deepEqual(await archiveIssue(detail, []), { refused: "No source can archive issues from the panel." });
  const archiveOutcome = (raw: object) => describeOutcome("archive_issue", JSON.stringify(raw));
  assert.deepEqual(archiveOutcome({ archive: { archived: "FAC-7" } }), { status: "done", message: "Archived FAC-7 as Canceled." });
  assert.deepEqual(archiveOutcome({ archive: { refused: "no" } }), { status: "failed", message: "no" });
  console.log("backlog regressions passed");
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await db.delete(backlogIssues).where(like(backlogIssues.id, `linear:${ns}-%`));
  await db.delete(jobs).where(like(jobs.id, `linear:${ns}-%`));
  if (intentIds.length > 0) await db.delete(intents).where(inArray(intents.id, intentIds));
  await db.delete(people).where(eq(people.id, personId));
  process.exit(process.exitCode ?? 0);
}
