import { desc, eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { db } from "../db/client";
import { digests, jobs } from "../db/schema";
import { digestDue, digestFacts, type DigestFacts, type DigestIssue, type DigestJob, type DigestPr } from "../lib/digest";
import { allSources } from "../lib/sources";
import { activeUsageLimit } from "../lib/usage-limit";
import { config } from "./config";

// The digest step: at each of factory.digestHours the runner compares the team's open issues with
// their jobs and PRs (lib/digest.ts) and stores one digests row. It only reads Linear.

/** Reads the jobs table and each source's issues and returns the digest's facts; writes nothing. */
export async function gatherDigest(now: Date): Promise<DigestFacts> {
  const issues: DigestIssue[] = [];
  const digestJobs: DigestJob[] = [];
  const prs: DigestPr[] = [];
  for (const source of allSources()) {
    if (!source.digestIssues) continue;
    const rows = await db
      .select({ external_id: jobs.external_id, key: jobs.key, title: jobs.title, stage: jobs.stage, stage_at: jobs.stage_at, pr_url: jobs.pr_url, stage_event_id: jobs.stage_event_id, usage_limit: jobs.usage_limit })
      .from(jobs)
      .where(eq(jobs.source, source.source));
    for (const r of rows) {
      digestJobs.push({ externalId: r.external_id, key: r.key, title: r.title, stage: r.stage, stageAt: r.stage_at?.toISOString() ?? null, usageLimited: activeUsageLimit(r) !== null });
      if (r.pr_url && (r.stage === "pr" || r.stage === "merged")) prs.push({ externalId: r.external_id, url: r.pr_url, state: r.stage === "pr" ? "open" : "merged" });
    }
    // A closed issue is not among the open ones, but one whose PR is still open is drift to report.
    const openPr = rows.filter((r) => r.pr_url && r.stage === "pr").map((r) => r.external_id);
    issues.push(...(await source.digestIssues(openPr)));
  }
  return digestFacts(issues, digestJobs, prs, now, { label: config.factory.label });
}

/** Writes the digest owed for the latest configured hour, if any; the unique slot keeps a restart or a second runner from writing it twice. */
export async function writeDigest(now = new Date()) {
  const [latest] = await db.select({ at: digests.at }).from(digests).orderBy(desc(digests.at)).limit(1);
  const slot = digestDue(config.factory.digestHours, now, latest?.at ?? null);
  if (!slot) return;
  const facts = await gatherDigest(now);
  const written = await db.insert(digests).values({ id: randomUUID(), at: slot, facts }).onConflictDoNothing({ target: digests.at }).returning({ id: digests.id });
  return written.length ? { slot: slot.toISOString(), issues: facts.issues.length, counts: facts.counts } : undefined;
}
