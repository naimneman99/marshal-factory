import "./test-guard";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { eventSchema, stageReportSchema } = await import("../lib/events");
const { htmlText, MAX_PLAYGROUND_BYTES } = await import("../lib/playground");
const { playgroundEvent, readPlayground } = await import("../lib/playground-file");
const { parseAssessment } = await import("../lib/assessment");

const dir = mkdtempSync(join(tmpdir(), "playground-regress-"));
const worktree = join(dir, "worktree");
mkdirSync(join(worktree, "playground"), { recursive: true });
const HTML = "<!-- built by the agent -->\n<!DOCTYPE html><html><body><script>alert(1)</script></body></html>";
writeFileSync(join(worktree, "playground/index.html"), HTML);
writeFileSync(join(worktree, "playground/page.txt"), HTML);
writeFileSync(join(worktree, "playground/fake.html"), "just text");
writeFileSync(join(worktree, "playground/binary.html"), Buffer.from([0x3c, 0x68, 0x74, 0x6d, 0x6c, 0x3e, 0xff, 0xfe]));
writeFileSync(join(worktree, "playground/huge.html"), `<!doctype html>${" ".repeat(MAX_PLAYGROUND_BYTES)}`);
writeFileSync(join(dir, "outside.html"), HTML);
symlinkSync(join(dir, "outside.html"), join(worktree, "escape.html"));

try {
  const read = readPlayground("playground/index.html", worktree);
  assert.ok(read.ok && read.bytes.toString() === HTML, "an HTML file in the worktree reads back as itself");
  const refusal = (file: string) => {
    const r = readPlayground(file, worktree);
    return r.ok ? null : r.reason;
  };
  assert.match(refusal("playground/gone.html")!, /does not exist/);
  assert.match(refusal("playground/page.txt")!, /not an \.html file/);
  assert.match(refusal("playground/fake.html")!, /not an HTML document/);
  assert.match(refusal("playground/binary.html")!, /not UTF-8/);
  assert.match(refusal("playground/huge.html")!, /over the 2000000 limit/);
  assert.match(refusal("playground")!, /not a file/);
  assert.match(refusal("../outside.html")!, /not inside/, "a relative path out of the worktree");
  assert.match(refusal("escape.html")!, /not inside/, "a symlink out of the worktree");
  assert.ok(htmlText("a.htm", Buffer.from("<html lang=en>")).ok, "a bare <html> start is HTML too");

  const ref = { file: "playground/index.html", title: "Try the sort" };
  const pr = { stage: "pr", summary: "Opened", prUrl: "https://github.com/o/r/pull/1" };
  const assessment = { recommendation: "merge", interpretation: "Sort.", assumptions: [], confidence: { confident: true }, playground: ref };
  assert.ok(stageReportSchema.safeParse({ ...pr, assessment }).success, "an assessment takes a playground");
  assert.ok(!stageReportSchema.safeParse({ ...pr, assessment: { ...assessment, playground: { file: "x.html", title: "" } } }).success, "a playground needs a title");
  assert.deepEqual(parseAssessment(assessment)?.playground, ref, "a stored assessment keeps its playground");

  const meta = { jobKey: "PG-1", stageEventId: "stage-1", sessionId: "mcp:x", at: 1 };
  const event = playgroundEvent(ref, meta, worktree);
  assert.ok(event && eventSchema.safeParse(event).success, "the reporter's event is valid");
  assert.equal(event.eventId, playgroundEvent(ref, { ...meta, at: 2 }, worktree)!.eventId, "a retried report sends the same id");
  assert.equal(Buffer.from(event.data, "base64").toString(), HTML);
  assert.equal(playgroundEvent({ ...ref, file: "playground/fake.html" }, meta, worktree), null, "an unreadable file sends nothing");

  console.log("playground regressions passed");
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
  process.exit(process.exitCode ?? 0);
}
