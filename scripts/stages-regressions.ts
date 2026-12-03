import "./test-guard";
import assert from "node:assert/strict";
import { STAGES, type Stage } from "../lib/events";
import { canTransition, causeOf, decideStage, RUNNER_CAUSES, runnerEventId, type Cause, type StageRow } from "../lib/stages";
import type { StopRecord } from "../lib/stop";
import { isStopped } from "../runner/binding";

const CAUSES: Cause[] = ["report", ...RUNNER_CAUSES];
const WORKING: Stage[] = ["queued", "triage", "investigating", "implementing", "verifying"];

const allowed: [Stage, Stage, Cause][] = [
  ["queued", "triage", "report"],
  ["triage", "investigating", "report"],
  ["triage", "implementing", "report"],
  ["triage", "waiting", "report"],
  ["triage", "failed", "report"],
  ["triage", "verifying", "report"],
  ["implementing", "implementing", "report"],
  ["investigating", "implementing", "report"],
  ["investigating", "waiting", "report"],
  ["implementing", "verifying", "report"],
  ["verifying", "implementing", "report"],
  ["verifying", "pr", "report"],
  ["pr", "pr", "report"],
  ["pr", "implementing", "conflict"],
  ["pr", "failed", "conflict"],
  ["pr", "implementing", "changes"],
  ["pr", "merged", "merged"],
  ["pr", "failed", "stop"],
  ["waiting", "queued", "resume"],
  ["waiting", "failed", "closed"],
  ["waiting", "failed", "stop"],
  ["waiting", "triage", "report"],
  ["waiting", "failed", "watchdog"],
  ["failed", "queued", "reclaim"],
  ["failed", "merged", "merged"],
  ["failed", "pr", "report"],
  ["failed", "pr", "adopt"],
  ...WORKING.flatMap((from): [Stage, Stage, Cause][] => [
    [from, "waiting", "usage"],
    ["waiting", from, "usage"],
    [from, "failed", "watchdog"],
    [from, "failed", "budget"],
    [from, "failed", "stop"],
    [from, "merged", "merged"],
    [from, "pr", "inferred"],
    [from, "waiting", "inferred"],
  ]),
];
for (const [from, to, cause] of allowed) {
  assert.equal(canTransition(from, to, cause), true, `${from} -> ${to} (${cause}) is allowed`);
}

const forbidden: [Stage, Stage, Cause][] = [
  ...STAGES.flatMap((to) => CAUSES.map((cause): [Stage, Stage, Cause] => ["merged", to, cause])),
  ...STAGES.flatMap((to) =>
    CAUSES.filter((c) => !(c === "reclaim" && to === "queued") && !(c === "merged" && to === "merged") && !((c === "report" || c === "adopt") && to === "pr")).map((cause): [Stage, Stage, Cause] => ["failed", to, cause]),
  ),
  ...STAGES.flatMap((from): [Stage, Stage, Cause][] => [[from, "queued", "report"], [from, "merged", "report"]]),
  ...STAGES.filter((s) => s !== "failed").map((from): [Stage, Stage, Cause] => [from, "queued", "reclaim"]),
  ...STAGES.filter((s) => s !== "waiting").map((from): [Stage, Stage, Cause] => [from, "queued", "resume"]),
  ...STAGES.filter((s) => s !== "pr").map((from): [Stage, Stage, Cause] => [from, "implementing", "conflict"]),
  ...STAGES.filter((s) => s !== "pr").map((from): [Stage, Stage, Cause] => [from, "implementing", "changes"]),
  ...STAGES.filter((s) => s !== "implementing").map((to): [Stage, Stage, Cause] => ["pr", to, "changes"]),
  ["waiting", "failed", "budget"],
  ["pr", "failed", "watchdog"],
  ["pr", "failed", "budget"],
  ["triage", "failed", "closed"],
  ["pr", "verifying", "conflict"],
  ...STAGES.flatMap((to) => (["pr", "waiting"] as const).map((from): [Stage, Stage, Cause] => [from, to, "inferred"])),
  ...WORKING.flatMap((from) => STAGES.filter((to) => to !== "pr" && to !== "waiting").map((to): [Stage, Stage, Cause] => [from, to, "inferred"])),
  // usage only parks a working run in waiting and sends it back to a working stage.
  ...WORKING.flatMap((from) => STAGES.filter((to) => to !== "waiting").map((to): [Stage, Stage, Cause] => [from, to, "usage"])),
  ...STAGES.filter((to) => !WORKING.includes(to)).map((to): [Stage, Stage, Cause] => ["waiting", to, "usage"]),
  ...STAGES.map((to): [Stage, Stage, Cause] => ["pr", to, "usage"]),
  // adopt only takes a failed job to pr.
  ...STAGES.filter((s) => s !== "failed").flatMap((from) => STAGES.map((to): [Stage, Stage, Cause] => [from, to, "adopt"])),
];
for (const [from, to, cause] of forbidden) {
  assert.equal(canTransition(from, to, cause), false, `${from} -> ${to} (${cause}) is forbidden`);
}

for (const cause of RUNNER_CAUSES) {
  assert.equal(causeOf(runnerEventId(cause, "abc", 2, "x")), cause, `a ${cause} event id names its cause`);
}
assert.equal(causeOf("6e4900b4c22c2f3554c3955c41923e5ebe07a3ff"), "report", "a hook's hashed event id is a thread report");
assert.equal(causeOf("regress-1-7"), "report");
const stopped = { stage: "failed" as const, stop_event_id: runnerEventId("stop", "x", 1, "e"), t3_thread_id: null, stop_sent_to: null };
assert.equal(isStopped(stopped), true, "runner/binding.ts reads a stop from the prefix runnerEventId writes");

const row: StageRow = { key: "FAC-7", stage: "implementing", stage_at: new Date(1_000), attempt: 2, stage_event_id: "e-1", stop: null };
const move = (over: Partial<Parameters<typeof decideStage>[1]>) => decideStage(row, { stage: "verifying", at: new Date(2_000), eventId: "e-2", ...over });
assert.deepEqual(move({}), { outcome: "apply", cause: "report" }, "a newer report on the current attempt applies");
assert.deepEqual(move({ branch: "factory/FAC-7-a2" }), { outcome: "apply", cause: "report" });
assert.deepEqual(move({ at: new Date(1_000) }), { outcome: "apply", cause: "report" }, "a report at the same instant still applies");
assert.deepEqual(move({ eventId: "e-1" }), { outcome: "skip", cause: "report", reason: "already applied" }, "the runner's own write is not applied twice");
assert.deepEqual(move({ at: new Date(500) }), { outcome: "skip", cause: "report", reason: "stale" });
assert.deepEqual(move({ branch: "factory/FAC-7" }), { outcome: "skip", cause: "report", reason: "earlier attempt" });
assert.deepEqual(move({ stage: "merged" }), { outcome: "refuse", cause: "report", reason: "implementing -> merged (report) is not in STAGE_TRANSITIONS" }, "only the runner marks a job merged");
assert.deepEqual(
  decideStage({ ...row, stage: "failed" }, { stage: "verifying", at: new Date(2_000), eventId: "e-3", branch: "factory/FAC-7-a2" }),
  { outcome: "refuse", cause: "report", reason: "failed -> verifying (report) is not in STAGE_TRANSITIONS" },
  "a working stage after failed without a reclaim is refused",
);
// A PR the thread opened after the run failed brings the job back to pr, unless the owner ended the attempt.
const failed: StageRow = { ...row, stage: "failed" };
const late = (over: Partial<Parameters<typeof decideStage>[1]> = {}) => ({ stage: "pr" as const, at: new Date(2_000), eventId: "e-3", branch: "factory/FAC-7-a2", ...over });
assert.deepEqual(decideStage(failed, late()), { outcome: "apply", cause: "report" }, "the thread's own late pr report applies");
assert.deepEqual(decideStage(failed, late({ eventId: runnerEventId("adopt", "x", 2, "e-1") })), { outcome: "apply", cause: "adopt" }, "and so does the runner's adoption");
const stop = { state: "confirmed", requestedAt: "2026-01-01T00:00:00Z", by: "owner", reason: "label removed", reopen: false } as StopRecord;
assert.deepEqual(
  decideStage({ ...failed, stop }, late()),
  { outcome: "refuse", cause: "report", reason: "failed -> pr (report) is refused: the owner ended this attempt" },
  "a stopped attempt is not brought back by a late report",
);
assert.equal(decideStage({ ...failed, stop }, late({ eventId: runnerEventId("adopt", "x", 2, "e-1") })).outcome, "refuse", "nor adopted");
assert.equal(decideStage({ ...failed, stage_event_id: runnerEventId("closed", "Canceled") }, late()).outcome, "refuse", "nor is an issue closed while it waited");
assert.deepEqual(decideStage({ ...failed, stop }, late({ stage: "merged", eventId: runnerEventId("merged", "u", "s") })), { outcome: "apply", cause: "merged" }, "a merge still counts after a stop");

console.log(`stages regressions passed: ${allowed.length} allowed and ${forbidden.length} forbidden transitions`);
