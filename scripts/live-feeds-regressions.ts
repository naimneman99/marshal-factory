import assert from "node:assert/strict";

// The panel's live feeds of whole tables. Neon Realtime sends the whole result again for any change to
// a query with ORDER BY or LIMIT, which spent the database's network transfer, so these have neither
// and the browser sorts them. Needs no database: the queries are only turned into SQL.

process.env.DATABASE_URL ??= "postgres://nobody@db.invalid/factory";
process.env.NEON_AUTH_BASE_URL ??= "https://auth.invalid/neondb/auth";
process.env.NEON_AUTH_COOKIE_SECRET ??= "x".repeat(32);
process.env.NEON_REALTIME_SECRET ??= `nrt_live_1${Buffer.alloc(32, 7).toString("base64url")}`;

const { agentsOverviewQuery, backlogQuery, feedFloor, jobsQuery, machinesQuery, runsQuery } = await import("../lib/live-queries");
const { FEED_ORDER } = await import("../components/panel/feeds");
const { panelJobColumns } = await import("../lib/panel-jobs");

const floor = feedFloor(new Date("2026-12-23T03:00:00Z"));
const feeds = { jobs: jobsQuery(floor), runs: runsQuery(floor), agents: agentsOverviewQuery(floor), backlog: backlogQuery(), machines: machinesQuery() };
for (const [name, query] of Object.entries(feeds)) {
  assert.doesNotMatch(query.toSQL().sql, /\b(order by|limit)\b/i, `${name} streams one changed row, not its whole result`);
}

// A renewal must seal the query the feed began with, so the floor holds for a whole month.
assert.equal(floor.toISOString(), "2026-10-01T00:00:00.000Z", "the month two months back");
assert.deepEqual(feedFloor(new Date("2026-12-01T00:00:00Z")), feedFloor(new Date("2026-12-31T23:59:59Z")), "one query all month");
assert.equal(feedFloor(new Date("2027-01-15T00:00:00Z")).toISOString(), "2026-11-01T00:00:00.000Z", "across a year");
assert.match(feeds.jobs.toSQL().sql, /"claimed_at" >= \$1 or "jobs"\."stage" not in \(\$2, \$3\)/, "an open job stays, however old");

for (const column of ["description", "source_state", "writeback"]) assert.ok(!(column in panelJobColumns), `${column} stays out of the feed`);
for (const column of ["id", "stage", "merge_decision", "merge_assessment", "stop", "demo"]) assert.ok(column in panelJobColumns, `the panel reads ${column}`);

// The order each query used to have.
const day = (n: number) => new Date(Date.UTC(2026, 11, n));
const days = (rows: Date[]) => rows.map((d) => d.getUTCDate());
assert.deepEqual(days([1, 3, 2].map((n) => ({ claimed_at: day(n) })).sort(FEED_ORDER.jobs).map((r) => r.claimed_at)), [3, 2, 1], "jobs: newest claim first");
assert.deepEqual(days([1, 3, 2].map((n) => ({ last_event_at: day(n) })).sort(FEED_ORDER.runs).map((r) => r.last_event_at)), [3, 2, 1], "runs: latest event first");
assert.deepEqual(days([1, 3, 2].map((n) => ({ started_at: day(n) })).sort(FEED_ORDER.agents).map((r) => r.started_at)), [3, 2, 1], "agents: latest start first");
assert.deepEqual(["b", "a"].map((id) => ({ id })).sort(FEED_ORDER.backlog), [{ id: "a" }, { id: "b" }], "backlog: by id");
assert.deepEqual(
  [{ name: "m", id: "2" }, { name: "m", id: "1" }, { name: "a", id: "9" }].sort(FEED_ORDER.machines).map((m) => m.id),
  ["9", "1", "2"],
  "machines: by name, then id",
);

console.log("live feeds: ok");
process.exit(0);
