import "./test-guard";
import assert from "node:assert/strict";

const { currentPercent, freshestPlanUsage, parseUsageResponse } = await import("../lib/plan-usage");
const { accessToken, planUsageCollector } = await import("../runner/plan-usage");
const { heartbeatSchema, parseHeartbeat } = await import("../lib/machine");

const readAt = new Date("2026-12-02T22:00:00Z");

// The endpoint's answer, trimmed: percents already, many windows null.
const usage = parseUsageResponse(
  {
    five_hour: { utilization: 45.0, utilization_precise: 44.9, resets_at: "2026-12-03T03:10:00.191623+00:00" },
    seven_day: { utilization: 69.0, resets_at: "2026-12-03T12:00:00+00:00" },
    seven_day_opus: null,
    extra_usage: { is_enabled: false },
  },
  readAt,
);
assert.deepEqual(usage, {
  fiveHour: { percent: 45, resetsAt: "2026-12-03T03:10:00.191623+00:00" },
  sevenDay: { percent: 69, resetsAt: "2026-12-03T12:00:00+00:00" },
  readAt: readAt.toISOString(),
});
assert.equal(parseUsageResponse({ five_hour: null }, readAt).fiveHour, null, "a plan without a 5-hour window reports none");
assert.equal(parseUsageResponse({ five_hour: { utilization: 130, resets_at: null } }, readAt).fiveHour?.percent, 100, "over the limit shows as full");
assert.throws(() => parseUsageResponse({ five_hour: { used: 3 } }, readAt), "another shape is refused, not guessed at");

assert.equal(currentPercent(usage.fiveHour!, Date.parse("2026-12-03T03:00:00Z")), 45);
assert.equal(currentPercent(usage.fiveHour!, Date.parse("2026-12-03T03:11:00Z")), 0, "a window past its reset starts again");

const older = { ...usage, readAt: "2026-12-02T21:00:00.000Z" };
assert.equal(freshestPlanUsage([older, null, usage, undefined]), usage, "the panel shows the newest reading");
assert.equal(freshestPlanUsage([null]), null);

// The heartbeat carries it, and a runner from before it parses as unknown.
assert.deepEqual(heartbeatSchema.shape.planUsage.parse(usage), usage);
assert.equal(parseHeartbeat({ cpu: { load1: 1, cores: 2 } })?.planUsage, "unknown");

// The login: read, never refreshed.
const credentials = (expiresAt: number) => async () => JSON.stringify({ claudeAiOauth: { accessToken: "tok", refreshToken: "r", expiresAt } });
assert.equal(await accessToken({ now: 1_000, read: credentials(1_000 + 3_600_000) }), "tok");
await assert.rejects(accessToken({ now: 1_000, read: credentials(1_000 + 30_000) }), /expired/, "a token about to expire is left to Claude Code");
await assert.rejects(accessToken({ read: async () => JSON.stringify({ mcpOAuth: {} }) }), "no Claude login, no reading");

// The collector reads at most every interval, and remembers a failure as long as a reading.
let clock = 0;
let reads = 0;
let fail = false;
const collect = planUsageCollector({
  read: async () => {
    reads++;
    if (fail) throw new Error("401");
    return usage;
  },
  everyMs: 300_000,
  now: () => clock,
});
assert.equal(await collect(), usage);
clock = 60_000;
assert.equal(await collect(), usage, "a beat inside the interval reuses the reading");
assert.equal(reads, 1);
clock = 300_000;
fail = true;
assert.equal(await collect(), "unknown", "a failed read reports unknown");
clock = 400_000;
assert.equal(await collect(), "unknown", "and is not retried until the interval passes");
assert.equal(reads, 2);

console.log("plan usage regressions passed");
