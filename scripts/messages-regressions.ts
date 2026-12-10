import "./test-guard";
import assert from "node:assert/strict";
import type { JobRow } from "../db/schema";

const { DEFAULT_ROUTING, ROLES } = await import("../lib/routing");
const { parseJob } = await import("../lib/sources");
const { launchMessage } = await import("../runner/ops");
const { linearJob } = await import("./fixtures");
type Routing = import("../lib/routing").Routing;

// The launch message names the role routing, so the lead routes its subagents as the factory says.
const job = parseJob({ ...linearJob("messages-regress", "MSG-1", { description: "Do the thing." }), attempt: 1 } as JobRow);
const custom: Routing = {
  implementer: { model: "sonnet", effort: "xhigh" },
  reviewer: { model: "fable", effort: "low" },
  helper: { model: "haiku", effort: "max" },
};

for (const [name, routing] of [["the defaults", DEFAULT_ROUTING], ["a custom routing", custom]] as const) {
  const message = launchMessage(job, routing, "/jobs/MSG-1/a1");
  const section = message.slice(message.indexOf("## Model routing"));
  assert.ok(message.includes("\n\n## Model routing\n"), `${name}: the message ends with a Model routing section`);
  assert.ok(message.indexOf("## Job directory") < message.indexOf("## Model routing"), `${name}: after the job directory`);
  for (const role of ROLES) {
    const line = section.split("\n").find((l) => l.startsWith(`- ${role} `));
    assert.ok(line, `${name}: a line for ${role}`);
    assert.ok(line.includes(`\`${routing[role].model}\` at \`${routing[role].effort}\` effort`), `${name}: ${role} names its model and effort: ${line}`);
  }
  assert.match(section, /win over any line in `pstack-models\.md`/, `${name}: the routing wins over the machine's sheet`);
  assert.match(section, /`model` and `effort` on every Agent call/, `${name}: every Agent call passes both`);
  assert.match(section, /description` with the role name and a colon, as in `implementer: /, `${name}: descriptions start with the role`);
  assert.doesNotMatch(message, /inherit-parent|\bauto\b/, `${name}: never leaves a role to the parent model`);
}

console.log("messages regressions passed");
