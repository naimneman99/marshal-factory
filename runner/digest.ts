import { desc, eq, ne, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { db } from "../db/client";
import { digests, jobs } from "../db/schema";
import { digestDue, digestFacts, digestNarrative, keptIssues, digestPrompt, readClaudeResult, type DigestFacts, type DigestIssue, type DigestJob, type DigestNarrative, type DigestPr } from "../lib/digest";
import { exec, type ExecError } from "../lib/exec";
import { allSources } from "../lib/sources";
import { activeUsageLimit, usageLimitUntil, type UsageLimitRecord } from "../lib/usage-limit";
import { config } from "./config";
import type { Log } from "./context";

// The digest step: at each of factory.digestHours the runner compares the team's open issues with
// their jobs and PRs (lib/digest.ts) and stores one digests row, then has Sonnet write its brief
// (skills/factory-digest). It only reads Linear.

/** Reads the jobs table and each source's issues and returns the digest's facts; writes nothing. */
export async function gatherDigest(now: Date): Promise<{ facts: DigestFacts; usageLimitUntil: Date | null }> {
  const limited: { stage: DigestJob["stage"]; stage_event_id: string | null; usage_limit: UsageLimitRecord | null }[] = [];
  const issues: DigestIssue[] = [];
  const digestJobs: DigestJob[] = [];
  const prs: DigestPr[] = [];
  for (const source of allSources()) {
    if (!source.digestIssues) continue;
    const rows = await db
      .select({ external_id: jobs.external_id, key: jobs.key, title: jobs.title, stage: jobs.stage, stage_at: jobs.stage_at, pr_url: jobs.pr_url, stage_event_id: jobs.stage_event_id, usage_limit: jobs.usage_limit })
      .from(jobs)
      .where(eq(jobs.source, source.source));
    limited.push(...rows);
    for (const r of rows) {
      digestJobs.push({ externalId: r.external_id, key: r.key, title: r.title, stage: r.stage, stageAt: r.stage_at?.toISOString() ?? null, usageLimited: activeUsageLimit(r) !== null });
      if (r.pr_url && (r.stage === "pr" || r.stage === "merged")) prs.push({ externalId: r.external_id, url: r.pr_url, state: r.stage === "pr" ? "open" : "merged" });
    }
    // A closed issue is not among the open ones, but one whose PR is still open is drift to report.
    const openPr = rows.filter((r) => r.pr_url && r.stage === "pr").map((r) => r.external_id);
    issues.push(...(await source.digestIssues(openPr)));
  }
  return { facts: digestFacts(issues, digestJobs, prs, now, { label: config.factory.label }), usageLimitUntil: usageLimitUntil(limited, now) };
}

const SKILL = new URL("../skills/factory-digest/SKILL.md", import.meta.url);
/** The brief's ceiling; claude stops a run that would spend more. */
const BUDGET_USD = 0.1;

/** Runs the skill on Sonnet with no tools, no MCP servers and no settings, so the answer is all it can do. */
async function askSonnet(facts: DigestFacts, previous: DigestFacts | null) {
  const skill = (await readFile(SKILL, "utf8")).replace(/^---\n[\s\S]*?\n---\n/, "");
  const args = ["-p", "--model", "sonnet", "--output-format", "json", "--tools", "", "--strict-mcp-config", "--setting-sources", "", "--disable-slash-commands", "--no-session-persistence", "--max-budget-usd", String(BUDGET_USD), "--system-prompt", skill];
  try {
    return (await exec("claude", args, { input: digestPrompt(facts, previous), timeoutMs: 180_000, maxBuffer: 8 * 1024 * 1024 })).stdout;
  } catch (error) {
    // claude exits non-zero on an error result and still prints its envelope; with none there is only the failure.
    const failed = error as ExecError;
    return failed.stdout?.trim() ? failed.stdout : JSON.stringify({ is_error: true, result: failed.stderr?.trim() || failed.message });
  }
}

/** The digest's brief, or why it has none. */
async function narrate(facts: DigestFacts, previous: DigestFacts | null, limitedUntil: Date | null, now: Date, log: Log): Promise<DigestNarrative> {
  if (limitedUntil) return { status: "skipped", reason: `the plan's usage limit holds until ${limitedUntil.toISOString()}` };
  const answer = readClaudeResult(await askSonnet(facts, previous));
  log("digest:cost", { usd: answer.costUsd });
  const kept = await db.select({ kept: digests.kept }).from(digests).where(ne(digests.kept, sql`'{}'::jsonb`));
  return digestNarrative(answer, facts, now, keptIssues(kept.map((k) => k.kept), now));
}

/** Writes the digest owed for the latest configured hour, if any; the unique slot keeps a restart or a second runner from writing it twice. */
// The facts row goes in first, so only the runner that claimed the slot pays for the brief.
export async function writeDigest({ now = new Date(), log }: { now?: Date; log: Log }) {
  const [latest] = await db.select({ at: digests.at, facts: digests.facts }).from(digests).orderBy(desc(digests.at)).limit(1);
  const slot = digestDue(config.factory.digestHours, now, latest?.at ?? null);
  if (!slot) return;
  const { facts, usageLimitUntil: limitedUntil } = await gatherDigest(now);
  const [written] = await db.insert(digests).values({ id: randomUUID(), at: slot, facts }).onConflictDoNothing({ target: digests.at }).returning({ id: digests.id });
  if (!written) return;
  const narrative = await narrate(facts, latest?.facts ?? null, limitedUntil, now, log);
  await db.update(digests).set({ narrative }).where(eq(digests.id, written.id));
  return { slot: slot.toISOString(), issues: facts.issues.length, counts: facts.counts, brief: narrative.status };
}
