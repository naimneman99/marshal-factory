import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { anchorEvents, checkPlaybookAnchors, installedPstack, missingAnchors, playbookAnchors, writtenAgainst } from "../lib/playbook-anchors";

// The sentences playbooks/factory.md patches in PStack's bundled playbooks. CI has no PStack, so this
// checks the parser and the check against fake installs; the runner and rollout check the real one.

const playbook = readFileSync(join(import.meta.dirname, "../playbooks/factory.md"), "utf8");
assert.match(writtenAgainst(playbook) ?? "", /^\d+\.\d+\.\d+$/, "it records the PStack version it was written against");

// Every sentence it patches in the bundled playbooks is an anchor, so a reworded one can be found.
const playbookChanges = playbookAnchors(playbook);
assert.equal(playbookChanges.length, 16, "the changes section quotes 16 bundled sentences");
assert.equal(playbookChanges.length, playbook.split("## Changes to the bundled playbooks")[1]!.match(/^- \*\*/gm)!.length, "every change bullet yields an anchor");
for (const anchor of [
  { verb: "Before", sentence: "Plan the fix." },
  { verb: "Replace", sentence: "Ask the user only with a stated, specific reason the control surface cannot reach the target, and only after driving it as far as it goes." },
  { verb: "Before", sentence: "Delegate code-writing to a subagent using your configured feature model" },
  { verb: "Before", sentence: "Run **Opening a PR**." },
  { verb: "In", sentence: "Title: `type(scope): subject`" },
  { verb: "After", sentence: "`## Blast Radius`, `## Verification`." },
  { verb: "Replace", sentence: "Verify each claim against the code per `../references/bugbot-triage.md`." },
] as const) {
  assert.ok(playbookChanges.some((a) => a.verb === anchor.verb && a.sentence === anchor.sentence), `the anchors hold ${anchor.verb} "${anchor.sentence}"`);
}
const bundle = (sentences: string[]) => sentences.map((s) => `1. Some step. ${s.replace(/ /g, "\n   ")} More words.`).join("\n");
const bundledText = bundle(playbookChanges.map((a) => a.sentence));
assert.deepEqual(missingAnchors(playbookChanges, bundledText), [], "a bundled text that holds every sentence, even wrapped, misses none");
const reworded = bundle(playbookChanges.map((a) => a.sentence.replace("Plan the fix.", "Plan the change.")));
assert.deepEqual(missingAnchors(playbookChanges, reworded), [{ verb: "Before", sentence: "Plan the fix." }], "a reworded sentence is reported missing");
assert.deepEqual(
  anchorEvents({ writtenAgainst: "1.0.0", installed: "1.1.0", anchors: 16, missing: [{ verb: "Before", sentence: "Plan the fix." }] }).at(-1),
  ["playbook:anchor-missing", { verb: "Before", anchor: "Plan the fix.", pstack: "1.1.0" }],
  "a missing anchor is logged with the installed PStack version",
);
assert.deepEqual(anchorEvents({ writtenAgainst: "1.0.0", installed: null, anchors: 16, missing: [] }), [["playbook:no-pstack", { writtenAgainst: "1.0.0" }]], "no PStack logs once");

// PStack is found as the playbook tells the agent: enabledPlugins, then the highest cached version.
const home = mkdtempSync(join(tmpdir(), "playbook-anchors-"));
try {
  assert.equal(installedPstack(home), null, "no settings, no PStack");
  mkdirSync(join(home, ".claude"));
  writeFileSync(join(home, ".claude/settings.json"), JSON.stringify({ enabledPlugins: { "other@m": true, "pstack@market": true } }));
  assert.equal(installedPstack(home), null, "enabled but not in the cache");
  for (const [version, text] of [["0.9.69", bundledText], ["0.15.46", reworded]]) {
    const dir = join(home, ".claude/plugins/cache/market/pstack", version, "skills/poteto-mode/playbooks");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "bug-fix.md"), text);
  }
  assert.equal(installedPstack(home)?.version, "0.15.46", "the highest version by number, not by string");
  const copy = join(home, "factory.md");
  writeFileSync(copy, playbook);
  assert.deepEqual(checkPlaybookAnchors(home, copy).missing, [{ verb: "Before", sentence: "Plan the fix." }], "the check reads the installed PStack");
  writeFileSync(join(home, ".claude/settings.json"), JSON.stringify({ enabledPlugins: { "pstack@market": false } }));
  assert.equal(checkPlaybookAnchors(home, copy).installed, null, "a disabled PStack counts as none");
} finally {
  rmSync(home, { recursive: true, force: true });
}

console.log("playbook anchor regressions passed");
