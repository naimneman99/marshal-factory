import "./test-guard";
import assert from "node:assert/strict";
import { commentId, linearClient, LinearError } from "../lib/linear";

type Vars = { name?: string; input: { id: string; name: string; body: string }; team?: string; after?: string | null; id?: string };
type Handler = (query: string, variables: Vars) => unknown;

function fakeLinear(handler: Handler, outages: ("reset-before" | "reset-after" | 500 | 429 | "ok")[]) {
  const requests: { query: string; variables: Vars }[] = [];
  const sleeps: number[] = [];
  const fetchFake = (async (_url: string, init: RequestInit) => {
    const request = JSON.parse(String(init.body));
    requests.push(request);
    const outage = outages.shift() ?? "ok";
    if (outage === "reset-before") throw new TypeError("fetch failed: ECONNRESET");
    const answer = handler(request.query, request.variables);
    if (outage === "reset-after") throw new TypeError("fetch failed: ECONNRESET");
    if (typeof outage === "number") return new Response("<html>busy</html>", { status: outage });
    return Response.json(answer);
  }) as unknown as typeof fetch;
  const client = linearClient("key", { fetch: fetchFake, sleep: async (ms) => void sleeps.push(ms) });
  return { client, requests, sleeps };
}

const teamHandler: Handler = () => ({ data: { teams: { nodes: [{ id: "t1", key: "FAC", states: { nodes: [] } }] } } });

{
  const { client, requests, sleeps } = fakeLinear(teamHandler, ["reset-before", "reset-before"]);
  assert.deepEqual(await client.team("FAC"), { id: "t1", states: [] }, "two resets, then the read succeeds");
  assert.equal(requests.length, 3);
  assert.equal(sleeps.length, 2, "it backed off between attempts");
  assert.ok(sleeps.every((ms) => ms > 0 && ms < 2_000), "and the backoff is short");
}
{
  const { client, requests } = fakeLinear(teamHandler, ["reset-before", "reset-before", "reset-before"]);
  await assert.rejects(client.team("FAC"), /ECONNRESET/, "a third reset surfaces the error");
  assert.equal(requests.length, 3, "after three attempts");
}
for (const status of [500, 429] as const) {
  const { client, requests } = fakeLinear(teamHandler, [status]);
  await client.team("FAC");
  assert.equal(requests.length, 2, `${status} is retried`);
}
{
  const { client, requests } = fakeLinear(teamHandler, [500, 500, 500]);
  await assert.rejects(client.team("FAC"), (error) => error instanceof LinearError && /answered 500/.test(error.message), "persistent 5xx surfaces as a LinearError");
  assert.equal(requests.length, 3);
}
{
  const { client, requests } = fakeLinear(() => ({ errors: [{ message: "Argument Validation Error" }] }), []);
  await assert.rejects(client.team("FAC"), /Argument Validation Error/);
  assert.equal(requests.length, 1, "a Linear error answer is never retried");
}
{
  const { client } = fakeLinear(() => ({ errors: [{ message: "Entity not found: Issue", extensions: { userPresentableMessage: "Could not find referenced Issue." } }] }), []);
  await assert.rejects(client.team("FAC"), (error) => error instanceof LinearError && error.code === "not_found", "a deleted or invisible issue is a not_found error");
}

{
  const comments = new Map<string, string>();
  const server: Handler = (_query, { input }) => {
    if (comments.has(input.id)) return { errors: [{ message: "conflict on insert", extensions: {} }] };
    comments.set(input.id, input.body);
    return { data: { commentCreate: { success: true } } };
  };
  const { client, requests } = fakeLinear(server, ["reset-after"]);
  const id = commentId("issue-1", "claim");
  await client.comment("issue-1", id, "Picked up");
  assert.equal(requests.length, 2, "the reset after Linear applied the write is retried");
  assert.equal(comments.size, 1, "and the retried comment is not posted twice");
  assert.deepEqual([...comments.keys()], [id]);
  assert.equal(new Set(requests.map((r) => r.variables.input.id)).size, 1, "both attempts carry the same comment id");
}

{
  const labels = new Map<string, string>();
  const server: Handler = (query, variables) => {
    if (query.includes("issueLabelCreate")) {
      const { id, name } = variables.input;
      if (labels.has(id)) return { errors: [{ message: "conflict on insert" }] };
      labels.set(id, name);
      return { data: { issueLabelCreate: { success: true } } };
    }
    return { data: { issueLabels: { nodes: [...labels].filter(([, n]) => n === variables.name).map(([id]) => ({ id, team: { id: "t1" } })) } } };
  };
  const { client } = fakeLinear(server, ["ok", "reset-after"]);
  const id = await client.labelId("t1", "needs-human");
  assert.equal(labels.size, 1, "a retried label create makes one label");
  assert.equal(await client.labelId("t1", "needs-human"), id, "and later lookups find that label");
}

{
  // The backlog: every page, blockers from the inverse relations, the shape the adapter maps.
  const node = (id: string) => ({
    id,
    identifier: `FAC-${id}`,
    title: "t",
    url: "u",
    state: { name: "Backlog", type: "backlog" },
    labels: { nodes: [{ name: "shop", parent: { name: "Repository" } }] },
    assignee: null,
    inverseRelations: {
      nodes: [{ type: "blocks", issue: { id: `b${id}`, identifier: `OPS-${id}`, title: "b", url: "u", state: { name: "Done", type: "completed" }, assignee: { id: "u1", name: "Ana" }, labels: { nodes: [] } } }],
    },
  });
  const pages: Record<string, unknown> = {
    first: { pageInfo: { hasNextPage: true, endCursor: "c1" }, nodes: [node("1"), node("2")] },
    c1: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [node("3")] },
  };
  const { client, requests } = fakeLinear((_query, { after }) => ({ data: { issues: pages[after ?? "first"] } }), []);
  const issues = await client.backlogIssues("FAC");
  assert.deepEqual(
    issues.map((i) => i.identifier),
    ["FAC-1", "FAC-2", "FAC-3"],
    "the backlog reads every page",
  );
  assert.deepEqual(
    requests.map((r) => [r.variables.team, r.variables.after]),
    [
      ["FAC", null],
      ["FAC", "c1"],
    ],
    "the next page from the last cursor, of the factory team",
  );
  assert.ok(/state: \{ type: \{ in: \["backlog", "unstarted", "triage"\] \} \}/.test(requests[0]!.query), "only issues that have not started");
  assert.deepEqual(issues[0]!.inverseRelations.nodes[0]!.issue.assignee, { id: "u1", name: "Ana" }, "a blocker's assignee, with no email");
}

{
  const { client, requests } = fakeLinear(
    () => ({ data: { issue: { state: { type: "started" }, team: { states: { nodes: [{ id: "s1", name: "Done", type: "completed", position: 3 }] } } } } }),
    [],
  );
  assert.deepEqual(await client.issueStates("b1"), { type: "started", states: [{ id: "s1", name: "Done", type: "completed", position: 3 }] }, "the issue's own team's states");
  assert.equal(requests[0]!.variables.id, "b1");
}

// The digest's read: paged by 50, open issues plus the named ones, no mutation.
{
  const node = (id: string) => ({
    id,
    identifier: `INS-${id}`,
    title: "t",
    url: "u",
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-02T00:00:00Z",
    state: { name: "Backlog", type: "backlog" },
    labels: { nodes: [] },
    project: null,
    projectMilestone: null,
  });
  const sent: { query: string; variables: Record<string, unknown> }[] = [];
  const fetch = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(init.body as string);
    sent.push(body);
    const first = body.variables.after === null;
    return Response.json({ data: { issues: { pageInfo: { hasNextPage: first, endCursor: first ? "c1" : null }, nodes: [node(first ? "1" : "2")] } } });
  }) as typeof globalThis.fetch;
  const got = await linearClient("key", { fetch }).digestIssues("INS", ["closed-1"]);
  assert.deepEqual(got.map((i) => i.id), ["1", "2"], "every page");
  assert.deepEqual(sent.map((b) => b.variables), [{ team: "INS", after: null, ids: ["closed-1"] }, { team: "INS", after: "c1", ids: ["closed-1"] }]);
  assert.match(sent[0]!.query, /issues\(first: 50,/);
  assert.doesNotMatch(sent[0]!.query, /mutation/, "reads only");
}

await assert.rejects(linearClient("key").team("FAC"), /Linear API was called during a regression run/, "the real client refuses to run under the test harness");

console.log("linear regressions passed");
