import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { db } from "../../db/client";
import { jobs, people } from "../../db/schema";
import { briefMissing } from "../../lib/context-pack";
import { isJobKey } from "../../lib/factory";
import { matchPerson, mayLaunch, mayLaunchSql } from "../../lib/people";
import { readRegistry, registerRepos, routeRepo, type Registry } from "../../lib/repositories";
import { allSources, jobId, parseJobs, sourceFor } from "../../lib/sources";
import type { JobDraft, JobId, JobSource, SourceAdapter } from "../../lib/sources/types";
import { checkoutRepo } from "../../lib/worktrees";
import { canReclaimSql, stoppingSql } from "../binding";
import { config } from "../config";
import { thisMachine } from "../heartbeat";
import { thisPerson } from "../person";
import { eachJob, IN_FLIGHT, mine } from "./shared";

/** This machine's factory checkouts, keyed by the GitHub repo each one tracks. */
export async function factoryCheckouts() {
  const checkouts = new Map<string, string>();
  for (const path of config.factory.repos) checkouts.set(await checkoutRepo(path), path);
  return checkouts;
}

const factoryRepos = async () => [...(await factoryCheckouts()).keys()];

/** Adds this machine's checkouts to the repository registry; the first becomes the default when none is. */
export async function registerCheckouts() {
  const repos = await factoryRepos();
  await registerRepos(db, repos, `runner ${(await thisMachine()).name}`, new Date());
  return repos;
}

/**
 * Claims ready jobs this machine has room for: its own working jobs plus the queued jobs no
 * machine holds yet in the repos it can launch stay under maxInFlight, so each machine queues only
 * what it could launch and the rest waits for one with room. The row insert is the claim; the
 * advisory lock serializes claimers. Each job goes to the repo its Repository label names, else to
 * the default repo (see lib/repositories.ts); with an empty registry, to this machine's first checkout.
 * A retry routes again from the labels the issue has now. A ticket assigned to another person is
 * left for their runner to claim under its own capacity (lib/people.ts). A job whose repo requires a
 * brief and whose issue lacks part of it is held (lib/context-pack.ts): claimed whatever the room,
 * so Needs you shows it, but it holds no slot and launches once the issue is complete.
 */
export async function claim({
  sources = allSources(),
  repos = factoryRepos,
  registry = () => readRegistry(db),
  person = thisPerson,
}: {
  sources?: readonly SourceAdapter<JobSource>[];
  repos?: () => Promise<string[]>;
  registry?: () => Promise<Registry>;
  /** Who this runner works for; see runner/person.ts. */
  person?: () => Promise<string | null>;
} = {}) {
  const ready: { source: SourceAdapter<JobSource>; draft: JobDraft }[] = [];
  const failed: string[] = [];
  // One source down must not hold back the others; its error is thrown once they are claimed.
  for (const source of sources) {
    try {
      for (const draft of await source.ready()) {
        if (isJobKey(draft.key)) ready.push({ source, draft });
        else failed.push(`${source.source} offered ${draft.key}, which is not a job key (see lib/factory.ts)`);
      }
    } catch (error) {
      failed.push(`${source.source}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const claimed = ready.length === 0 ? { claimed: [], inFlight: 0 } : await claimDrafts(ready, repos, registry, person);
  if (failed.length > 0) throw new Error(`could not read ready work from ${failed.join("; ")} (claimed ${claimed.claimed.join(", ") || "nothing"})`);
  return claimed;
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * A queued job no machine has launched follows its ticket's assignee. Its source offers it as ready
 * on every pass until a launch announces the claim, so each pass hands it to whoever is assigned
 * now; reassigning a waiting ticket is how it moves to another person's runner. Returns the keys it moved.
 */
async function reassignQueued(tx: Tx, responsible: ReadonlyMap<JobId, string | null>) {
  if (responsible.size === 0) return [];
  const assigned = JSON.stringify([...responsible].map(([id, person]) => ({ id, person })));
  const moved = await tx.execute<{ key: string }>(sql`
    update ${jobs} set responsible_id = v.person
    from jsonb_to_recordset(${assigned}::jsonb) as v(id text, person text)
    where ${jobs.id} = v.id and ${jobs.stage} = 'queued' and ${jobs.machine_id} is null and ${jobs.t3_thread_id} is null
      and ${jobs.responsible_id} is distinct from v.person
    returning ${jobs.key}`);
  return moved.rows.map((row) => row.key);
}

type Refresh = { id: JobId; title: string; description: string | null; missing: string[] | null };

/**
 * A queued job no machine has launched follows its issue's text, as its source offers it on every
 * pass: an edit to the issue, or its repo no longer requiring a brief, is how a held job is released
 * and how one becomes held. `missing` is what the issue lacks were a brief required; the job's own
 * repo decides whether it is. Returns the keys it changed.
 */
async function refreshQueued(tx: Tx, drafts: readonly Refresh[], requiring: readonly string[], now: Date) {
  if (drafts.length === 0) return [];
  const brief = sql`case when ${jobs.repo} in (select jsonb_array_elements_text(${JSON.stringify(requiring)}::jsonb)) then v.missing end`;
  const refreshed = await tx.execute<{ key: string }>(sql`
    update ${jobs} set title = v.title, description = v.description, brief_missing = ${brief}, updated_at = ${now}
    from jsonb_to_recordset(${JSON.stringify(drafts)}::jsonb) as v(id text, title text, description text, missing jsonb)
    where ${jobs.id} = v.id and ${jobs.stage} = 'queued' and ${jobs.machine_id} is null and ${jobs.t3_thread_id} is null
      and (${jobs.title} is distinct from v.title or ${jobs.description} is distinct from v.description or ${jobs.brief_missing} is distinct from ${brief})
    returning ${jobs.key}`);
  return refreshed.rows.map((row) => row.key);
}

async function claimDrafts(
  ready: readonly { source: SourceAdapter<JobSource>; draft: JobDraft }[],
  repos: () => Promise<string[]>,
  registry: () => Promise<Registry>,
  person: () => Promise<string | null>,
) {
  const [checkouts, known, myPerson] = await Promise.all([repos(), registry(), person()]);
  const targets = [...new Set([...checkouts, ...known.filter((r) => r.enabled).map((r) => r.repo)])];
  if (targets.length === 0) throw new Error("no repository is registered and factory.repos is empty, so there is no repository to claim work for");
  const targetOf = (source: SourceAdapter<JobSource>, draft: JobDraft) => routeRepo(source.overrides(draft.sourceState), known).repo ?? checkouts[0] ?? targets[0]!;
  const requiring = known.filter((r) => r.require_brief).map((r) => r.repo);
  const me = await mine();
  return db.transaction(async (tx) => {
    // The lock's name predates other sources; runners on older code take the same one.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('marshal-factory linear-poll'))`);
    const everyone = await tx.select().from(people);
    const responsible = new Map(ready.map(({ source, draft }) => [jobId(source.source, draft.externalId), matchPerson(everyone, draft.assignee)] as const));
    // Before the count, so a job just assigned to another person no longer holds a slot here.
    const reassigned = await reassignQueued(tx, responsible);
    // Before the count too, so a job an edit released holds its slot and one held since does not.
    const refreshed = await refreshQueued(
      tx,
      ready.map(({ source, draft }) => ({ id: jobId(source.source, draft.externalId), title: draft.title, description: draft.description, missing: briefMissing(draft.description, true) })),
      requiring,
      new Date(),
    );
    // Only the queued jobs this machine could launch count: another person's backlog must not keep it from its own tickets.
    const [{ count }] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(jobs)
      .where(
        or(
          and(me, or(inArray(jobs.stage, IN_FLIGHT), stoppingSql)),
          and(isNull(jobs.machine_id), eq(jobs.stage, "queued"), isNull(jobs.brief_missing), inArray(jobs.repo, targets), mayLaunchSql(myPerson)),
        ),
      );
    let inFlight = count;
    const claimed: string[] = [];
    const elsewhere: string[] = [];
    const held: string[] = [];
    for (const { source, draft } of ready) {
      const id = jobId(source.source, draft.externalId);
      const owner = responsible.get(id) ?? null;
      if (!mayLaunch(owner, myPerson)) {
        elsewhere.push(draft.key);
        continue;
      }
      const target = targetOf(source, draft);
      const brief_missing = briefMissing(draft.description, requiring.includes(target));
      if (!brief_missing && inFlight >= config.factory.maxInFlight) continue;
      const now = new Date();
      const inserted = await tx
        .insert(jobs)
        .values({
          id,
          source: source.source,
          external_id: draft.externalId,
          key: draft.key,
          title: draft.title,
          url: draft.url,
          description: draft.description,
          repo: target,
          writeback: draft.writeback,
          source_state: draft.sourceState,
          responsible_id: owner,
          brief_missing,
          // Unused, but NOT NULL without a default until migration 0034 has run.
          budget_usd: 5,
          claimed_at: now,
          updated_at: now,
        })
        // A failed job that got its label back is retried as a fresh attempt on a new branch.
        .onConflictDoUpdate({
          target: jobs.id,
          set: {
            attempt: sql`${jobs.attempt} + 1`,
            previous_failure: sql`${jobs.stage_summary}`,
            stage: "queued",
            stage_at: null,
            stage_summary: null,
            question: null,
            pr_url: null,
            stage_event_id: null,
            synced_event_id: null,
            t3_thread_id: null,
            machine_id: null,
            provider: null,
            model: null,
            effort: null,
            routing: null,
            execution: null,
            ticket_overrides: null,
            session_id: null,
            nudged_at: null,
            nudged_stage: null,
            conflict_head: null,
            resume_context: null,
            stop_sent_to: null,
            stop_event_id: null,
            stop: null,
            answered_at: null,
            answer: null,
            merge_assessment: null,
            merge_decision: null,
            title: draft.title,
            url: draft.url,
            description: draft.description,
            repo: target,
            writeback: draft.writeback,
            source_state: sql`${jobs.source_state} || excluded.source_state`,
            responsible_id: owner,
            brief_missing,
            claimed_at: now,
            updated_at: now,
          },
          // No new attempt while a launch is pending or a stop is owed; see runner/binding.ts.
          setWhere: canReclaimSql,
        })
        .returning({ key: jobs.key });
      if (inserted.length === 0) continue;
      if (brief_missing) {
        held.push(draft.key);
        continue;
      }
      inFlight++;
      claimed.push(draft.key);
    }
    return {
      claimed,
      inFlight,
      ...(held.length > 0 && { held }),
      ...(refreshed.length > 0 && { refreshed }),
      ...(reassigned.length > 0 && { reassigned }),
      ...(elsewhere.length > 0 && { elsewhere }),
    };
  });
}

/** Tells each queued job's source it was picked up; the adapter skips jobs it already announced. A held job is never announced. */
export async function announceClaims() {
  const queued = await db
    .select()
    .from(jobs)
    .where(and(await mine(), eq(jobs.stage, "queued"), isNull(jobs.brief_missing)))
    .orderBy(asc(jobs.claimed_at), asc(jobs.key));
  const failed = await eachJob(parseJobs(queued), (job) => sourceFor(job.source).announceClaim(job));
  // Thrown so the intent is retried and the timer reports it.
  if (failed.length > 0) throw new Error(`could not announce ${failed.join("; ")}`);
}
