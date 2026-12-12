import { and, asc, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { db } from "../../db/client";
import { jobs } from "../../db/schema";
import type { Execution } from "../../lib/execution";
import { attemptBranch } from "../../lib/factory";
import { mayLaunchSql } from "../../lib/people";
import type { Routing } from "../../lib/routing";
import { readSettings, resolveExecution, resolveHarness, resolveRouting, type HarnessChoice } from "../../lib/settings";
import { parseJobs } from "../../lib/sources";
import type { TicketRecord } from "../../lib/ticket-overrides";
import { heldStoppingSql, PENDING, stoppingSql } from "../binding";
import { config } from "../config";
import { leaseSlot } from "../lifecycle";
import { jobFiles, launchMessage } from "./messages";
import { IN_FLIGHT, mine } from "./shared";
import { deliverStops } from "./stop-requests";

// A launch's hold on a job, from the queue to a bound thread: what is ready to launch, the
// compare-and-set that claims it for this machine, what the launch records on the way, and the
// binding that ends it.

export type LaunchSlot = {
  id: string;
  repos: readonly string[];
  maxInFlight: number;
  /** The person the machine's runner works for (runner/person.ts); absent or null, it launches only unassigned jobs. */
  person?: string | null;
};

/** The harness new threads start on: the panel's saved settings, else this runner's config. */
export async function effectiveHarness() {
  return resolveHarness(await readSettings(db), config.factory);
}

/** One read of the settings for a launch pass: the harness, where threads start, and the role routing they name. */
export async function launchSettings() {
  const saved = await readSettings(db);
  return { harness: resolveHarness(saved, config.factory), execution: resolveExecution(saved), routing: resolveRouting(saved) };
}

/**
 * Marks a queued job as being launched by this machine, as one compare-and-set: false when another
 * launch or machine holds the job, the machine has no checkout of its repo, the job is another
 * person's (lib/people.ts), the job is held for its brief (lib/context-pack.ts), or the machine is full.
 * The capacity count is read in the same statement, which holds because one machine runs one
 * runner and its launches run one at a time. The harness, where it runs, the ticket's overrides and
 * the role routing are recorded with the marker, so a launch that launch recovery binds later still
 * says what it ran on.
 */
export async function claimLaunch(
  key: string,
  marker: string,
  machine: LaunchSlot,
  harness?: HarnessChoice,
  where?: { execution: Execution; ticket: TicketRecord | null; routing: Routing },
) {
  if (machine.repos.length === 0) return false;
  const working = sql.join(IN_FLIGHT.map((stage) => sql`${stage}`), sql`, `);
  const claimed = await db
    .update(jobs)
    .set({
      t3_thread_id: marker,
      machine_id: machine.id,
      ...(harness && { provider: harness.provider, model: harness.model, effort: harness.effort ?? null }),
      ...(where && { execution: where.execution, ticket_overrides: where.ticket, routing: where.routing }),
    })
    .where(
      and(
        eq(jobs.key, key),
        isNull(jobs.t3_thread_id),
        isNull(jobs.session_id),
        isNull(jobs.machine_id),
        isNull(jobs.brief_missing),
        inArray(jobs.repo, [...machine.repos]),
        mayLaunchSql(machine.person),
        sql`(select count(*) from jobs held where held.machine_id = ${machine.id} and (held.stage in (${working}) or ${heldStoppingSql})) < ${machine.maxInFlight}`,
      ),
    )
    .returning({ key: jobs.key });
  return claimed.length > 0;
}

/** Clears a launch that made no thread, with any sandbox and login slot it held; the caller ends the sandbox first. */
export async function releaseLaunch(key: string, marker: string) {
  await db
    .update(jobs)
    .set({ t3_thread_id: null, machine_id: null, provider: null, model: null, effort: null, routing: null, execution: null, ticket_overrides: null, sandbox_id: null, codex_slot: null })
    .where(and(eq(jobs.key, key), eq(jobs.t3_thread_id, marker)));
}

/** Leases a free login slot to a launch that holds its marker; undefined when every slot is held. */
export const leaseCodexSlot = (key: string, marker: string, slots: readonly string[]) =>
  leaseSlot(and(eq(jobs.key, key), eq(jobs.t3_thread_id, marker)), slots);

/** Records the harness a launch fell back to after its sandbox refused the one it was claimed with. */
export async function recordHarness(key: string, marker: string, { provider, model, effort }: HarnessChoice) {
  await db.update(jobs).set({ provider, model, effort: effort ?? null }).where(and(eq(jobs.key, key), eq(jobs.t3_thread_id, marker)));
}

export async function recordSandbox(key: string, marker: string, sandboxId: string) {
  const recorded = await db
    .update(jobs)
    .set({ sandbox_id: sandboxId })
    .where(and(eq(jobs.key, key), eq(jobs.t3_thread_id, marker)))
    .returning({ key: jobs.key });
  if (recorded.length === 0) throw new Error(`${key} no longer holds launch ${marker}`);
}

export async function machineInFlight(machineId: string) {
  const [{ count }] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(jobs)
    .where(and(eq(jobs.machine_id, machineId), or(inArray(jobs.stage, IN_FLIGHT), stoppingSql)));
  return count;
}

/** Jobs any machine has claimed that are still being built, whose pack files a queued job must not share (lib/context-pack.ts overlapHolds). */
export async function buildingJobs() {
  return db
    .select({ key: jobs.key, repo: jobs.repo, description: jobs.description })
    .from(jobs)
    .where(and(isNotNull(jobs.machine_id), inArray(jobs.stage, IN_FLIGHT)));
}

export async function pendingLaunches() {
  const rows = await db
    .select()
    .from(jobs)
    .where(and(await mine(), sql`${jobs.t3_thread_id} like ${`${PENDING}%`}`));
  return rows.map((i) => ({
    key: i.key,
    repo: i.repo,
    marker: i.t3_thread_id!,
    branch: attemptBranch(i.key, i.attempt),
    stage: i.stage,
    execution: i.execution,
    sandbox_id: i.sandbox_id,
    codex_slot: i.codex_slot,
  }));
}

/** The jobs ready to launch, each with its context's files and its first message, which names them and this pass's role routing. */
export async function toLaunch(routing: Routing) {
  const rows = await db
    .select()
    .from(jobs)
    .where(
      and(
        // A waiting job whose thread died and whose question was answered relaunches too.
        or(eq(jobs.stage, "queued"), and(eq(jobs.stage, "waiting"), isNotNull(jobs.resume_context))),
        isNull(jobs.t3_thread_id),
        isNull(jobs.session_id),
        isNull(jobs.machine_id),
        // Held until its issue has the context pack its repo requires.
        isNull(jobs.brief_missing),
        // An earlier attempt's sandbox still holds its login until teardown hands it back.
        isNull(jobs.sandbox_id),
        isNull(jobs.sandbox_snapshot),
        isNull(jobs.codex_slot),
      ),
    )
    .orderBy(asc(jobs.claimed_at), asc(jobs.key));
  return parseJobs(rows).map((job) => ({
    job,
    key: job.key,
    sandbox_id: null,
    attempt: job.attempt,
    source: job.source,
    repo: job.repo,
    branch: attemptBranch(job.key, job.attempt),
    threadTitle: `${job.key} ${job.title}`,
    files: jobFiles(job),
    message: (dir: string) => launchMessage(job, routing, dir),
    routing,
  }));
}

/**
 * The one way the runner binds a thread to a job. It delivers an owed stop right after, so a
 * stop recorded while the launch was pending reaches the thread however the binding happened.
 */
export async function bindThread(key: string, threadId: string) {
  const [bound] = await db
    .update(jobs)
    .set({ t3_thread_id: threadId, updated_at: new Date() })
    .where(eq(jobs.key, key))
    .returning({ id: jobs.id });
  if (!bound) throw new Error(`No claimed job ${key}`);
  const stopped = await deliverStops(bound.id);
  return { bound: key, threadId, stopped: stopped.length > 0 };
}
