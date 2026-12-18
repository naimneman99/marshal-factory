import "./test-guard";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { JobHost } from "../lib/host";

const { factorySchema } = await import("../lib/config");
const { factoryPlaybook, jobExecution, REPO_PLAYBOOK, withPlaybook } = await import("../lib/playbook");
const { imageProblem, installPlaybooks, pinnedVersions, playbooksVersion, SANDBOX_PLAYBOOKS } = await import("../lib/sandbox");
const { conflictMessage } = await import("../lib/conflicts");
const { resumeMessage } = await import("../lib/resume");
const { nudgeMessage } = await import("../lib/watchdog");
const { PLAYGROUND_CDN_HOSTS } = await import("../lib/playground");

const root = resolve(import.meta.dirname, "..");
const pins = factorySchema.parse({}).sandbox;

// Where the playbook is: the image's copy in a sandbox, the runner's checkout on its own machine.
assert.equal(factoryPlaybook("modal"), "/opt/marshal-factory/playbooks/factory.md");
assert.equal(factoryPlaybook("local"), join(root, "playbooks/factory.md"));
assert.ok(existsSync(factoryPlaybook("local")), "the local path is a file the runner's thread can open");
const none = { sandbox_id: null, sandbox_snapshot: null };
assert.equal(jobExecution({ execution: "modal", ...none }), "modal");
assert.equal(jobExecution({ execution: null, sandbox_id: null, sandbox_snapshot: "im-snap" }), "modal", "a hibernated job without a recorded execution ran in a sandbox");
assert.equal(jobExecution({ execution: null, ...none }), "local");

// The launch message names the host's path, and a repo copy only adds notes.
const calls: string[][] = [];
const host = (hasCopy: boolean): JobHost =>
  ({
    t3: "t3",
    run: async (command: string, args: string[]) => {
      calls.push([command, ...args]);
      if (!hasCopy) throw Object.assign(new Error("exit 128"), { code: 128 });
      return { stdout: "", stderr: "" };
    },
  }) as unknown as JobHost;
for (const execution of ["modal", "local"] as const) {
  const path = factoryPlaybook(execution);
  calls.length = 0;
  const bare = await withPlaybook("Work FAC-1: Title", execution, host(false), "/work/repo");
  assert.ok(bare.startsWith("Work FAC-1: Title\n\n## Factory playbook\n"), `${execution}: the section follows the message`);
  assert.ok(bare.includes(`The factory playbook is ${path}.`), `${execution}: names ${path}`);
  assert.ok(!bare.includes(REPO_PLAYBOOK), `${execution}: a repo without a copy hears nothing about one`);
  assert.deepEqual(calls, [["git", "-C", "/work/repo", "cat-file", "-e", `origin/main:${REPO_PLAYBOOK}`]], `${execution}: the copy is looked up on main in the job's checkout`);
  const withCopy = await withPlaybook("Work FAC-1: Title", execution, host(true), "/work/repo");
  assert.ok(withCopy.includes(`This repository also has ${REPO_PLAYBOOK}. The factory playbook at ${path} is authoritative`), `${execution}: the factory playbook wins over a repo copy`);
  assert.ok(withCopy.includes("only for notes specific to this repository"));
}

// Follow-ups name the same path the launch did.
for (const path of [factoryPlaybook("modal"), factoryPlaybook("local")]) {
  for (const [name, text] of [
    ["conflict", conflictMessage("FAC-1", "https://github.com/o/r/pull/1", path)],
    ["resume", resumeMessage("FAC-1", "Which one?", "The first.", path)],
    ["nudge", nudgeMessage("FAC-1", "implementing", 30, path)],
  ] as const) {
    assert.ok(text.includes(`factory playbook (${path})`), `${name} names ${path}`);
    assert.ok(!text.includes(REPO_PLAYBOOK), `${name} does not point at a repo copy`);
  }
}

// The image build copies both playbooks and records the hash of what the image holds.
const files = new Map<string, string>();
const fs = { writeText: async (text: string, path: string) => void files.set(path, text), readText: async (path: string) => files.get(path)! };
const version = await installPlaybooks(fs);
assert.deepEqual([...files.keys()], [`${SANDBOX_PLAYBOOKS}/factory.md`, `${SANDBOX_PLAYBOOKS}/onboarding.md`]);
for (const file of ["factory.md", "onboarding.md"]) assert.equal(files.get(`${SANDBOX_PLAYBOOKS}/${file}`), readFileSync(join(root, "playbooks", file), "utf8"), `${file} is copied as is`);
assert.match(version, /^[0-9a-f]{12}$/);
assert.equal(version, pinnedVersions(pins).playbooks, "the image's playbooks match the runner's pin");
const garbled = { ...fs, readText: async (path: string) => `${files.get(path)!} ` };
assert.notEqual(await installPlaybooks(garbled), version, "an image that holds other text records another version");

// A changed playbook makes an image built before it outdated.
const image = { imageId: "im-test", t3Version: pins.t3Version, versions: pinnedVersions(pins), factoryCommit: "abc", builtAt: "now" };
assert.equal(imageProblem(image, pins), undefined);
const edited = playbooksVersion((file) => `${readFileSync(join(root, "playbooks", file), "utf8")}\nOne more rule.`);
assert.notEqual(edited, version, "an edit changes the version");
const older = { ...image, versions: { ...image.versions, playbooks: edited } };
assert.equal(imageProblem(older, pins), `Rebuild the sandbox image: Factory playbooks ${edited} → ${version}; the runner rebuilds it on its tick, or run bun scripts/sandbox-image.ts`);
assert.match(imageProblem({ ...image, versions: { ...image.versions, playbooks: undefined } }, pins)!, /^Rebuild the sandbox image: Factory playbooks missing → /, "an image from before the playbooks shipped is outdated");

// What the playbook points at still resolves from outside the repo.
const playbook = readFileSync(join(root, "playbooks/factory.md"), "utf8");
assert.match(playbook, /^---\nextends: bug-fix, feature, opening-a-pr, babysit\npstack: /, "it extends PStack's bundled playbooks, which the image and the runner have");
assert.ok(playbook.includes("`factory-verify`") && playbook.includes("hooks/verify.ts"), "it names factory-verify by PATH and by the factory root, not by a repo path");
assert.ok(!playbook.includes(REPO_PLAYBOOK), "it never names a repo copy as its own location");

// The lead only orchestrates: the implementer reads the code, runs the checks and takes the screenshots.
assert.ok(playbook.includes("the context pack verbatim"), "the implementer's brief carries the pack as the issue wrote it");
assert.ok(playbook.includes("run `factory-verify` once"), "the lead runs factory-verify once per pushed head");
assert.ok(playbook.includes("You never read source beyond `git diff --stat` and the reviewer's findings"), "the lead reads no source");
assert.ok(playbook.includes("re-run no check the implementer reported"), "the lead does not repeat the implementer's checks");
assert.ok(!playbook.includes("Run the repo's lint, typecheck, tests and build locally"), "local checks moved to the implementer");
assert.ok(playbook.includes("you do not retake them") && playbook.includes("the `file` the implementer returned"), "screenshots come from the implementer");
assert.ok(playbook.includes("goes to a fresh implementer as a fix round"), "a failure is fixed by a fresh implementer, not the lead");

// Small runs and mechanical fixes stay with the lead; a small fix diff needs no second review.
assert.ok(playbook.includes("## Small runs") && playbook.includes("A small run spawns no implementer"), "a small pack is implemented by the lead");
assert.ok(playbook.includes("A mechanical fix, such as running the repo's formatter"), "the lead makes mechanical fixes itself");
assert.ok(playbook.includes("When that fix diff changes at most 20 lines") && playbook.includes("skip the second review"), "a small fix diff skips the second review");
assert.ok(playbook.includes("Skip the files it says to read first") && playbook.includes("read only the ones this run follows"), "the lead loads only the PStack files it uses");

// Long work splits into fresh implementers that start from a short handoff, never a transcript.
assert.ok(playbook.includes("Make one fresh Agent call per stage of the pack's `<stages>`"), "one fresh implementer per stage");
assert.ok(playbook.includes("reaches about 45 turns before its brief is done") && playbook.includes("stops at a clean commit"), "an implementer stops near 45 turns");
assert.ok(playbook.includes("After three not-done handoffs in a row, or one with no new commits, report `failed`"), "not-done handoffs cannot loop forever");
assert.ok(playbook.includes("spawn a fresh implementer with the pack and the handoff for the rest"), "the rest goes to a fresh implementer");
assert.ok(playbook.includes("`git diff --stat $(git merge-base origin/main HEAD)`") && playbook.includes("`git log --oneline origin/main..HEAD`"), "the handoff carries the diff stat and the commit list");
assert.ok(playbook.includes("handoff notes of at most 300 words"), "the handoff notes are capped at 300 words");
assert.ok(playbook.includes("Never its transcript or its full report"), "the handoff never carries the earlier session");
assert.ok(readFileSync(join(root, "docs/context-pack.md"), "utf8").includes("size each to finish well under 45 turns"), "the pack sizes each stage for one fresh implementer");
for (const file of ["agents/factory-implementer.md", ".claude/agents/factory-implementer.md", ".claude/agents/factory-implementer-ui.md"]) {
  const implementer = readFileSync(join(root, file), "utf8");
  for (const [field, why] of [
    ["**Commits:**", "its commits"],
    ["with its exit code", "each check's exit code"],
    ["**Screenshots:**", "its screenshot files"],
    ["**Open questions:**", "its open questions"],
    ["**Handoff:** `Done.` or `Not done.`, then at most 300 words", "its handoff notes"],
  ] as const) {
    assert.ok(implementer.includes(field), `${file} reports ${why}, which the lead consumes`);
  }
  assert.ok(implementer.includes("Stop at about 45 turns when the brief is not done"), `${file} stops near 45 turns`);
  assert.ok(implementer.includes("put independent commands in one Bash call"), `${file} batches commands, since every turn re-reads the context`);
  assert.ok(implementer.includes("`demo.command` of the repo's `.factory/setup.json`") && implementer.includes("Open a screenshot at most once"), `${file} starts the app from the recipe and reads each screenshot once`);
  assert.ok(implementer.includes("**Playground:** `playground/index.html`") && implementer.includes("info/exclude"), `${file} returns an uncommitted playground`);
  for (const host of PLAYGROUND_CDN_HOSTS) assert.ok(implementer.includes(`\`${host}\``), `${file} names ${host}, which the playground's sandbox allows`);
}

// Every behaviour change carries a playground the implementer writes last, kept out of the PR diff.
const playgroundRule = playbook.match(/^- \*\*Show the intent in a playground\.\*\*.*$/m)?.[0] ?? "";
assert.ok(playgroundRule.includes("`playground/index.html`") && playgroundRule.includes("`.git/info/exclude`") && playgroundRule.includes("rather than a new subagent"), "the brief asks for an uncommitted playground as the last step");
const assessmentSection = playbook.slice(playbook.indexOf("## Merge assessment"));
assert.ok(assessmentSection.includes("`playground`: `{ file, title }`") && assessmentSection.includes("docs-only or test-only PR skips it, and `notes` says why"), "the assessment attaches the playground or says why not");
for (const quality of ["shows the intent in its first screen", "before/after toggle", "offline with inline fixtures", "only from the CDN allowlist", "calls no real service"]) {
  assert.ok(assessmentSection.includes(quality), `a good playground ${quality}`);
}
for (const host of PLAYGROUND_CDN_HOSTS) assert.ok(assessmentSection.includes(`\`${host}\``), `the playbook's CDN allowlist names ${host}, as the sandbox's CSP does`);

// The merge gate: a reviewer that sees the diff, Acceptance, Invariants and factory-verify's result, two rounds at most.
const gate = playbook.match(/^- \*\*Gate the PR on a reviewer\.\*\*.*$/m)?.[0] ?? "";
assert.ok(gate.includes("After `factory-verify` passes") && gate.includes("before you open the PR or report `pr`"), "the review gate sits between verifying and pr");
assert.ok(gate.includes("on the `reviewer` route") && gate.includes("`reviewer:`"), "the reviewer runs on the reviewer route and is grouped as one");
assert.ok(gate.includes('`subagent_type: "factory-reviewer"`'), "the review gate spawns the read-only reviewer agent");
assert.ok(gate.includes("`git diff origin/main...HEAD`"), "the reviewer reviews the branch's whole diff");
assert.ok(gate.includes("`<acceptance>` and `<invariants>` blocks verbatim") && gate.includes("`factory-verify`'s exit codes"), "it sees Acceptance, Invariants and factory-verify's result");
assert.ok(gate.includes("reads only the files the diff touches") && gate.includes("`file:line`"), "it reads only the diff's files and cites file:line");
assert.ok(gate.includes("`git diff <reviewed head>..HEAD`"), "the second review sees only the fix diff");
assert.ok(gate.includes("At most two rounds") && gate.includes("make the recommendation `handover`"), "two rounds at most, then handover");
assert.ok(playbook.includes('**Before** "Run **Opening a PR**." run the review gate'), "the bundled playbooks run the gate before opening the PR");
assert.ok(playbook.includes("Pass `review`: the reviewer's last verdict quoted verbatim"), "the merge assessment quotes the reviewer's verdict");

const issueSkill = readFileSync(join(root, "skills/factory-issue/SKILL.md"), "utf8");
assert.ok(issueSkill.includes("schema, service, handler and view") && issueSkill.includes("propose Stages"), "the issue skill proposes Stages for a ticket that spans layers");
assert.ok(issueSkill.includes("sized to finish well under 70 implementer turns"), "each proposed stage fits one fresh implementer");

// docs/core.md anchors the contracts by `path:line`; a moved line must fail here, not mislead a reader.
const anchors = [...readFileSync(join(root, "docs/core.md"), "utf8").matchAll(/`([\w./-]+):(\d+)`(?: \(`([^`]+)`\))?/g)];
assert.ok(anchors.length >= 20, `docs/core.md anchors its contracts and channels by path:line (found ${anchors.length})`);
for (const [anchor, path, line, symbol] of anchors) {
  const file = join(root, path!);
  assert.ok(existsSync(file), `docs/core.md: ${anchor} names a missing file`);
  const lines = readFileSync(file, "utf8").split("\n");
  const n = Number(line);
  assert.ok(n >= 1 && n <= lines.length, `docs/core.md: ${anchor} is past the end of ${path} (${lines.length} lines)`);
  if (symbol) assert.ok(lines[n - 1]!.includes(symbol), `docs/core.md: ${path}:${line} no longer holds ${symbol}`);
}

console.log("playbook regressions passed");
process.exit(0);
