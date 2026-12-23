import { and, eq, inArray, notInArray, sql } from "drizzle-orm";
import { db } from "../db/client";
import { backlogIssues, jobs, people } from "../db/schema";
import { backlogKind, kindSince, ownerTasks, type CompleteDetail, type QueueDetail } from "../lib/backlog";
import { archiveComment, type ArchiveDetail } from "../lib/digest";
import { matchPerson } from "../lib/people";
import { readRegistry, routeRepo, type Registry } from "../lib/repositories";
import { allSources, jobId, sourceFor } from "../lib/sources";
import { parseJobId, SOURCE_SHAPES } from "../lib/sources/shapes";
import type { BacklogDraft, JobId, JobSource, SourceAdapter } from "../lib/sources/types";
import { claim } from "./ops";

// The backlog step: every tick each runner reads every source's backlog (SourceAdapter.backlog)
// and replaces that source's backlog_issues rows, so an issue whose last blocker closed is in the
// inbox as Ready to start within one tick. Runners refresh side by side; an advisory lock per
// source orders their writes, and each write is the whole of what its runner read, so the rows
// converge on the source. The inbox's Queue and Mark done (lib/inbox-actions.ts) end here too.

type Source = SourceAdapter<JobSource>;
type Routed = { draft: BacklogDraft; repo: string };

/** A failed or merged job's issue is the backlog's again; any other job holds its issue. */
const RELEASED_STAGES = ["failed", "merged"] as const;

/** Postgres refuses an upsert that touches one row twice, so a page overlap must not repeat an issue. */
const unique = (routed: readonly Routed[]) => [...new Map(routed.map((r) => [r.draft.externalId, r])).values()];

/**
 * An issue goes to the repo its claim would pick, here without the runner's own checkout as the
 * fallback, so every runner routes it the same; one that lands in no enabled repo is left out.
 */
function route(source: Source, drafts: readonly BacklogDraft[], registry: Registry): Routed[] {
  const enabled = new Set(registry.filter((r) => r.enabled).map((r) => r.repo));
  return drafts.flatMap((draft) => {
    const repo = routeRepo(source.overrides(draft.sourceState), registry).repo;
    return repo && enabled.has(repo) ? [{ draft, repo }] : [];
  });
}

async function writeRows(source: JobSource, rows: readonly Routed[], now: Date) {
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`backlog_issues ${source}`}))`);
    const before = new Map(
      (await tx.select({ id: backlogIssues.id, blockers: backlogIssues.blockers, kind_at: backlogIssues.kind_at }).from(backlogIssues).where(eq(backlogIssues.source, source))).map(
        (row) => [row.id, { kind: backlogKind(row.blockers), at: row.kind_at }] as const,
      ),
    );
    const everyone = await tx.select().from(people);
    const values = rows.map(({ draft, repo }) => {
      const id = jobId(source, draft.externalId);
      return {
        id,
        source,
        external_id: draft.externalId,
        key: draft.key,
        title: draft.title,
        url: draft.url,
        repo,
        state: draft.state,
        assignee: draft.assignee,
        blockers: draft.blockers,
        responsible_id: matchPerson(everyone, draft.assignee),
        kind_at: kindSince(before.get(id), backlogKind(draft.blockers), now),
        seen_at: now,
      };
    });
    if (values.length > 0) {
      const columns = Object.keys(values[0]!).filter((column) => column !== "id");
      // A row nothing changed on is left alone: rewriting it would send it to every open panel, each tick.
      const compared = columns.filter((column) => column !== "seen_at");
      const row = (of: string) => sql.raw(`(${compared.map((column) => `${of}.${column}`).join(", ")})`);
      await tx
        .insert(backlogIssues)
        .values(values)
        .onConflictDoUpdate({
          target: backlogIssues.id,
          set: Object.fromEntries(columns.map((column) => [column, sql.raw(`excluded.${column}`)])),
          setWhere: sql`${row("backlog_issues")} is distinct from ${row("excluded")}`,
        });
    }
    const seen = values.map((v) => v.id);
    await tx.delete(backlogIssues).where(and(eq(backlogIssues.source, source), seen.length > 0 ? notInArray(backlogIssues.id, seen) : undefined));
  });
}

type SourceRefresh = { issues: number; queued: string[]; errors: string[] };

async function refreshSource(source: Source, registry: Registry, now: Date): Promise<SourceRefresh> {
  const routed = unique(route(source, await source.backlog!(), registry));
  const ids = routed.map((r) => jobId(source.source, r.draft.externalId));
  const claimed = ids.length === 0 ? [] : await db.select({ id: jobs.id, stage: jobs.stage }).from(jobs).where(inArray(jobs.id, ids));
  const held = new Set(claimed.filter((j) => !(RELEASED_STAGES as readonly string[]).includes(j.stage)).map((j) => j.id));
  const hadJob = new Set(claimed.map((j) => j.id));
  const open = routed.filter((r) => !held.has(jobId(source.source, r.draft.externalId)));

  // Queued before the write, so an issue the factory starts by itself never shows as Ready. An issue
  // that already had a job is left to the owner: its failure would otherwise be retried in a loop.
  const auto = new Set(registry.filter((r) => r.queue_when_unblocked).map((r) => r.repo));
  const queued: string[] = [];
  const errors: string[] = [];
  for (const { draft, repo } of open) {
    if (!source.queue || !auto.has(repo) || backlogKind(draft.blockers) !== "ready" || hadJob.has(jobId(source.source, draft.externalId))) continue;
    try {
      await source.queue(draft.externalId);
      queued.push(draft.key);
    } catch (error) {
      errors.push(`queue ${draft.key}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  await writeRows(
    source.source,
    open.filter((r) => !queued.includes(r.draft.key)),
    now,
  );
  return { issues: open.length - queued.length, queued, errors };
}

export type BacklogDeps = { sources?: readonly Source[]; registry?: () => Promise<Registry>; now?: Date };

/**
 * Replaces each source's backlog rows with what it shows now: its open issues that no job holds,
 * routed to an enabled repo, with their blockers and responsible person. A ready issue in a repo
 * set to Queue when unblocked is queued instead. A source that fails keeps its rows, and its error
 * is thrown once the others are refreshed.
 */
export async function refreshBacklog({ sources = allSources(), registry: readKnown = () => readRegistry(db), now = new Date() }: BacklogDeps = {}) {
  const registry = await readKnown();
  let issues = 0;
  const queued: string[] = [];
  const errors: string[] = [];
  for (const source of sources) {
    if (!source.backlog) continue;
    try {
      const done = await refreshSource(source, registry, now);
      issues += done.issues;
      queued.push(...done.queued);
      errors.push(...done.errors);
    } catch (error) {
      errors.push(`${source.source}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (errors.length > 0) throw new Error(`backlog refresh: ${errors.join("; ")} (${issues} issues, queued ${queued.join(", ") || "nothing"})`);
  return { issues, ...(queued.length > 0 && { queued }) };
}

const readIssue = async (id: string) => (await db.select().from(backlogIssues).where(eq(backlogIssues.id, id)))[0];

/** The job that holds an issue now, if any. */
const holdingJob = async (id: JobId) =>
  (await db.select({ key: jobs.key }).from(jobs).where(and(eq(jobs.id, id), notInArray(jobs.stage, [...RELEASED_STAGES]))))[0];

export type QueueResult = { queued: string; claimed: boolean } | { refused: string };

/**
 * The inbox's Queue: the source queues the issue the way a person adding the factory label does,
 * then the claim runs, so the job starts now when a runner has room. A replay after the issue left
 * the backlog finds its job and says so.
 */
export async function queueIssue(
  { issueId }: QueueDetail,
  { claimReady = claim, refresh = () => refreshBacklog() }: { claimReady?: () => Promise<unknown>; refresh?: () => Promise<unknown> } = {},
): Promise<QueueResult> {
  const issue = await readIssue(issueId);
  if (!issue) {
    const job = await holdingJob(parseJobId(issueId).id);
    return job ? { queued: job.key, claimed: true } : { refused: "The issue is no longer in the backlog." };
  }
  if (backlogKind(issue.blockers) !== "ready") return { refused: `${issue.key} is no longer ready to start; something blocks it again.` };
  const source = sourceFor(issue.source);
  if (!source.queue) return { refused: `${SOURCE_SHAPES[issue.source].label} issues can't be queued from the panel.` };
  await source.queue(issue.external_id);
  await claimReady();
  await refresh();
  return { queued: issue.key, claimed: (await holdingJob(jobId(issue.source, issue.external_id))) !== undefined };
}

export type CompleteResult = { completed: string; issue: string; ready: boolean } | { refused: string };

/**
 * The inbox's Mark done on an owner task: the source closes the blocker as done, then the backlog
 * refreshes, so the issue turns Ready to start at once when that was its last one.
 */
export async function completeBlocker({ issueId, blockerId }: CompleteDetail, { refresh = () => refreshBacklog() } = {}): Promise<CompleteResult> {
  const issue = await readIssue(issueId);
  if (!issue) return { refused: "The issue is no longer in the backlog." };
  const blocker = issue.blockers.find((b) => b.externalId === blockerId);
  if (blocker?.done) return { completed: blocker.key, issue: issue.key, ready: backlogKind(issue.blockers) === "ready" };
  if (!blocker || backlogKind(issue.blockers) !== "needs_you" || !ownerTasks(issue.blockers).includes(blocker)) {
    return { refused: `${blocker?.key ?? "That issue"} is no longer a task of yours blocking ${issue.key}.` };
  }
  const source = sourceFor(issue.source);
  if (!source.complete) return { refused: `${SOURCE_SHAPES[issue.source].label} issues can't be closed from the panel.` };
  await source.complete(blocker.externalId);
  await refresh();
  const after = await readIssue(issueId);
  return { completed: blocker.key, issue: issue.key, ready: after !== undefined && backlogKind(after.blockers) === "ready" };
}

export type ArchiveResult = { archived: string } | { refused: string };

/** The digest's Archive: the source posts the digest's reason on the issue, then cancels it. */
export async function archiveIssue(detail: ArchiveDetail, sources: readonly Source[] = allSources()): Promise<ArchiveResult> {
  const source = sources.find((s) => s.digestIssues && s.archive);
  if (!source?.archive) return { refused: "No source can archive issues from the panel." };
  await source.archive(detail.issue, { key: detail.digestId, body: archiveComment(detail) });
  return { archived: detail.issue };
}
