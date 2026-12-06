/**
 * Where a version stands: every issue in a Linear project milestone, its state, and whether it is
 * ready to start (each issue that blocks it is closed) or blocked, and by what. Read-only.
 *
 *   bun scripts/milestone.ts "v0.2.0" [--json]
 *
 * Matches the first milestone whose name starts with the argument, in any project. A blocker is
 * closed once its state type is completed, canceled or duplicate, as the backlog counts it.
 */
import { parseArgs } from "node:util";
import { loadConfig } from "../lib/config";

const { values, positionals } = parseArgs({ options: { json: { type: "boolean" } }, allowPositionals: true });
const prefix = positionals[0];
if (!prefix) {
  console.error('usage: bun scripts/milestone.ts "<milestone name prefix>" [--json]');
  process.exit(2);
}

const CLOSED = new Set(["completed", "canceled", "duplicate"]);
type State = { name: string; type: string };
type Issue = {
  identifier: string;
  title: string;
  state: State;
  inverseRelations: { nodes: { type: string; issue: { identifier: string; state: State } }[] };
};
type Milestone = { name: string; project: { name: string }; issues: { nodes: Issue[] } };

async function gql<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
  const res = await fetch("https://api.linear.app/graphql", {
    method: "POST",
    headers: { Authorization: loadConfig().linearApiKey, "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables }),
  });
  const body = (await res.json()) as { data?: T; errors?: unknown };
  if (!body.data) throw new Error(`Linear: ${JSON.stringify(body.errors)}`);
  return body.data;
}

// Two queries: Linear refuses one that nests every milestone's issues and their relations.
const { projectMilestones } = await gql<{ projectMilestones: { nodes: { id: string; name: string }[] } }>(`{ projectMilestones(first: 250) { nodes { id name } } }`);
const found = projectMilestones.nodes.find((m) => m.name.startsWith(prefix));
if (!found) {
  console.error(`no milestone starts with "${prefix}"`);
  process.exit(1);
}
const { projectMilestone: milestone } = await gql<{ projectMilestone: Milestone }>(
  `query($id: String!) { projectMilestone(id: $id) { name project { name }
    issues(first: 100) { nodes { identifier title state { name type }
      inverseRelations(first: 25) { nodes { type issue { identifier state { name type } } } } } } } }`,
  { id: found.id },
);

const rows = milestone.issues.nodes
  .map((i) => {
    const blockers = i.inverseRelations.nodes.filter((r) => r.type === "blocks" && !CLOSED.has(r.issue.state.type)).map((r) => r.issue.identifier);
    const status = CLOSED.has(i.state.type) ? "done" : blockers.length ? "blocked" : "ready";
    return { key: i.identifier, state: i.state.name, status, blockedBy: blockers, title: i.title };
  })
  .sort((a, b) => Number(a.key.split("-")[1]) - Number(b.key.split("-")[1]));

if (values.json) {
  console.log(JSON.stringify({ milestone: milestone.name, project: milestone.project.name, issues: rows }, null, 2));
} else {
  const count = (s: string) => rows.filter((r) => r.status === s).length;
  console.log(`${milestone.project.name} / ${milestone.name}: ${count("done")} done, ${count("ready")} ready, ${count("blocked")} blocked`);
  for (const r of rows) console.log(`${r.key.padEnd(7)} ${r.status.padEnd(7)} ${r.state.padEnd(11)} ${r.title}${r.blockedBy.length ? `  (blocked by ${r.blockedBy.join(" ")})` : ""}`);
}
