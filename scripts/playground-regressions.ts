import "./test-guard";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { eventSchema, stageReportSchema } = await import("../lib/events");
const { htmlText, MAX_PLAYGROUND_BYTES, PLAYGROUND_CDN_HOSTS } = await import("../lib/playground");
const { playgroundEvent, readPlayground } = await import("../lib/playground-file");
const { parseAssessment } = await import("../lib/assessment");
const { attachmentRefusal, reportStage, stageEvents } = await import("../lib/report-stage");
const { eq } = await import("drizzle-orm");
const { db } = await import("../db/client");
const { events, jobPlaygrounds, jobs, runs } = await import("../db/schema");
const { linearJob } = await import("./fixtures");
const { TEST_MACHINE_ID } = await import("../lib/config");
const { attemptBranch } = await import("../lib/factory");
const { ingest } = await import("../lib/ingest");
const { playgroundUrl } = await import("../lib/playground");
const { GET } = await import("../app/api/jobs/[key]/playground/route");
const KEY = `PGR-${Date.now()}`;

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


  // --- the reporter: the playground goes ahead of its stage event, and a bad file refuses the report
  const report = stageReportSchema.parse({ ...pr, assessment });
  const identity = { jobKey: "PG-1", branch: "factory/PG-1", sessionId: "mcp:factory/PG-1" };
  const sent = stageEvents(identity, report, 5, true, worktree);
  assert.deepEqual(sent.map((e) => e.kind), ["session_start", "playground", "stage"], "the playground arrives before its stage event");
  const [, played, staged] = sent;
  assert.ok(played?.kind === "playground" && played.stageEventId === staged!.eventId, "the playground names its stage event");
  assert.equal(attachmentRefusal(report, worktree), null);
  const withFile = (file: string) => stageReportSchema.parse({ ...pr, assessment: { ...assessment, playground: { ...ref, file } } });
  assert.match(attachmentRefusal(withFile("playground/huge.html"), worktree)!, /^Can't attach the playground: .*over the 2000000 limit/);
  assert.match(attachmentRefusal(withFile("playground/page.txt"), worktree)!, /^Can't attach the playground: .*not an \.html file/);
  assert.match(attachmentRefusal(withFile("../outside.html"), worktree)!, /^Can't attach the playground: .*not inside/);
  const replied = await reportStage({ ...pr, assessment: { ...assessment, playground: { ...ref, file: "playground/fake.html" } } }, { env: {}, cwd: worktree, posts: false, opening: false });
  assert.ok(!replied.ok && /not an HTML document/.test(replied.text), `report_stage refuses it and says why: ${replied.text}`);
  const accepted = await reportStage({ ...pr, assessment }, { env: {}, cwd: worktree, posts: false, opening: false });
  assert.ok(accepted.ok, accepted.text);

  // --- the panel serves the current report's playground from a sandbox, and nothing for a stale URL
  await db.insert(jobs).values(linearJob(`playground-regress-${KEY}`, KEY, { machine_id: TEST_MACHINE_ID, stage: "verifying", attempt: 1 }));
  const get = (v: string | null) => GET(new Request(`http://panel${playgroundUrl(KEY, v)}`), { params: Promise.resolve({ key: KEY }) } as never);
  assert.equal((await get("")).status, 404, "a job with no report has no playground");
  const live = stageEvents({ jobKey: KEY, branch: attemptBranch(KEY, 1), sessionId: `mcp:${attemptBranch(KEY, 1)}` }, report, 6, true, worktree);
  assert.deepEqual((await ingest(db, live)).refused, [], "the pr report and its playground apply");
  const reportId = live.at(-1)!.eventId;
  const [job] = await db.select({ reportId: jobs.assessment_event_id }).from(jobs).where(eq(jobs.key, KEY));
  assert.equal(job!.reportId, reportId);
  const served = await get(reportId);
  assert.equal(served.status, 200);
  assert.equal(served.headers.get("content-type"), "text/html; charset=utf-8");
  const csp = served.headers.get("content-security-policy")!;
  assert.ok(csp.startsWith("sandbox allow-scripts;") && !csp.includes("allow-same-origin"), "scripts run in an opaque origin, never allow-same-origin");
  assert.ok(csp.includes("connect-src 'none'") && csp.includes("default-src 'none'"), "a playground calls no service");
  const scriptSrc = csp.split("; ").find((d) => d.startsWith("script-src "))!.split(" ").slice(1);
  assert.deepEqual(scriptSrc.filter((s) => !s.startsWith("'")), [...PLAYGROUND_CDN_HOSTS], "scripts load only from the CDN allowlist");
  assert.match(served.headers.get("cache-control")!, /^private,.*immutable/);
  assert.equal(await served.text(), HTML, "the panel serves the stored HTML");
  const stale = await get("older-report");
  assert.equal(stale.status, 404, "a URL from an earlier report never shows this report's playground");
  assert.equal(stale.headers.get("content-security-policy"), null);
  assert.equal((await get(null)).status, 404, "a URL without v shows nothing");
  const bare = stageEvents({ jobKey: KEY, branch: attemptBranch(KEY, 1), sessionId: `mcp:${attemptBranch(KEY, 1)}` }, stageReportSchema.parse({ ...pr, assessment: { ...assessment, playground: undefined } }), 7, false, worktree);
  assert.deepEqual((await ingest(db, bare)).refused, []);
  assert.equal((await get(bare.at(-1)!.eventId)).status, 404, "a report without a playground has none, even with its own v");

  console.log("playground regressions passed");
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await db.delete(jobPlaygrounds).where(eq(jobPlaygrounds.job_key, KEY));
  await db.delete(events).where(eq(events.job_key, KEY));
  await db.delete(runs).where(eq(runs.job_key, KEY));
  await db.delete(jobs).where(eq(jobs.key, KEY));
  rmSync(dir, { recursive: true, force: true });
  process.exit(process.exitCode ?? 0);
}
