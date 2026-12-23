import { and, asc, eq, isNull, lt, or, sql } from "drizzle-orm";
import type { z } from "zod";
import { db } from "../db/client";
import { intentReceipts, intents, jobs, type IntentRow } from "../db/schema";
import { INTENT_KINDS, isIntentKind, type IntentKind, type IntentRoute } from "../lib/intent-kinds";
import { ONLINE_WINDOW_MS, TICK_GRACE_MS } from "../lib/machine";
import type { RunnerContext } from "./context";
import { errorDetail } from "../lib/error-detail";

// How the runner takes intents: one handler per kind, declared with defineIntent in runner/intents/
// and enabled in factory.plugins.ts. A kind's route and attempts are data in lib/intent-kinds.ts,
// since the panel and the ingest Function write intents without runner code.

export type IntentDefinition<K extends IntentKind = IntentKind> = {
  kind: K;
  route: IntentRoute;
  /** How often a failing intent is tried before it is closed with its error. */
  attempts: number;
  run: (intent: IntentRow, ctx: RunnerContext) => Promise<object>;
  /** The result as the runner logs it; the intent row always keeps all of it. */
  loggable: (result: object) => object;
};

/** The intent a handler sees: its detail parsed by the kind's schema, or the raw text when it has none. */
export type HandledIntent<K extends IntentKind, D> = Omit<IntentRow, "kind" | "detail"> & { kind: K; detail: D };

/**
 * Declares how the runner handles one kind. With a `detail` schema the detail is parsed as JSON
 * inside the handler's try, so a malformed detail fails the intent like any other error. A result
 * with an `error` key is a failure: the intent stays open and is retried, up to the kind's attempts.
 */
export function defineIntent<const K extends IntentKind, D = string | null>(definition: {
  kind: K;
  detail?: z.ZodType<D>;
  handle: (intent: HandledIntent<K, D>, ctx: RunnerContext) => Promise<object>;
  loggable?: (result: object) => object;
}): IntentDefinition<K> {
  const { kind, detail: schema, handle, loggable = (result) => result } = definition;
  return {
    kind,
    ...INTENT_KINDS[kind],
    run: async (intent, ctx) => {
      const detail = schema ? schema.parse(JSON.parse(intent.detail ?? "null")) : (intent.detail as D);
      return handle({ ...intent, kind, detail }, ctx);
    },
    loggable,
  };
}

/**
 * One handler per kind, checked once at startup: a handler for a kind lib/intent-kinds.ts lacks, two
 * handlers for one kind, or a kind without a handler stops the runner before it takes anything.
 */
export function intentRegistry(definitions: readonly IntentDefinition[]): ReadonlyMap<string, IntentDefinition> {
  const byKind = new Map<string, IntentDefinition>();
  for (const definition of definitions) {
    if (!isIntentKind(definition.kind)) throw new Error(`intent ${definition.kind} has a handler but is not in lib/intent-kinds.ts`);
    if (byKind.has(definition.kind)) throw new Error(`intent ${definition.kind} has two handlers`);
    byKind.set(definition.kind, definition);
  }
  const unhandled = Object.keys(INTENT_KINDS).filter((kind) => !byKind.has(kind));
  if (unhandled.length > 0) throw new Error(`no handler for intent ${unhandled.join(", ")}`);
  return byKind;
}

export type Delivery = "lease" | "receipt" | "skip";

export function deliveryFor(kind: IntentKind, owner: string | null, me: string, hasPush = false): Delivery {
  const { route } = INTENT_KINDS[kind];
  switch (route) {
    case "any":
      return "lease";
    case "owner":
      return owner === null || owner === me ? "lease" : "skip";
    case "broadcast":
      return "receipt";
    case "push":
      return hasPush ? "lease" : "skip";
    default: {
      const unhandled: never = route;
      throw new Error(`no delivery for route ${String(unhandled)}`);
    }
  }
}

/**
 * Longer than the runner queue's step timeout, so a step the queue gave up on but that still runs
 * cannot be started again while it holds the lease. The timer redoes every intent's work, so a
 * crashed runner's intent waiting out its lease delays nothing that matters.
 */
export const LEASE_MINUTES = 10;
/** A broadcast stays open this long for machines that were offline when it arrived. */
const BROADCAST_MINUTES = 10;

/** Takes an open intent for this machine. A lease that ran out belongs to a runner that crashed or hung. */
export async function leaseIntent(id: string, machineId: string) {
  const leased = await db
    .update(intents)
    .set({ leased_by: machineId, lease_until: sql`now() + make_interval(mins => ${LEASE_MINUTES})` })
    .where(
      and(
        eq(intents.id, id),
        isNull(intents.handled_at),
        or(isNull(intents.leased_by), lt(intents.lease_until, sql`now()`)),
      ),
    )
    .returning({ id: intents.id });
  return leased.length > 0;
}

/** Records that this machine took a broadcast; false when it already had. */
export async function receiptIntent(id: string, machineId: string) {
  const inserted = await db
    .insert(intentReceipts)
    .values({ intent_id: id, machine_id: machineId, handled_at: new Date() })
    .onConflictDoNothing()
    .returning({ id: intentReceipts.intent_id });
  return inserted.length > 0;
}

export async function recordReceipt(id: string, machineId: string, result: unknown) {
  await db
    .update(intentReceipts)
    .set({ result: JSON.stringify(result).slice(0, 2000) })
    .where(and(eq(intentReceipts.intent_id, id), eq(intentReceipts.machine_id, machineId)));
}

/** Closes a broadcast once no online machine is missing a receipt, or once it is too old to matter. */
export async function closeBroadcast(id: string) {
  const receipts = sql`(select count(*) from intent_receipts r where r.intent_id = ${id})`;
  // isOnline as SQL: the window follows the tick the machine reported, when it reported one.
  const online = sql`case when jsonb_typeof(m.heartbeat->'tickSeconds') = 'number' then (m.heartbeat->>'tickSeconds')::float8 + ${TICK_GRACE_MS / 1000} else 0 end`;
  const missing = sql`exists (
    select 1 from machines m
    where m.last_seen_at > now() - make_interval(secs => greatest(${ONLINE_WINDOW_MS / 1000}, ${online}))
      and not exists (select 1 from intent_receipts r where r.intent_id = ${id} and r.machine_id = m.id)
  )`;
  await db
    .update(intents)
    .set({ handled_at: new Date(), result: sql`(${receipts})::text || ' receipts'` })
    .where(
      and(
        eq(intents.id, id),
        isNull(intents.handled_at),
        or(sql`${intents.created_at} < now() - make_interval(mins => ${BROADCAST_MINUTES})`, sql`not ${missing}`),
      ),
    );
}

export type OpenIntent = { intent: IntentRow; owner: string | null };

/** The open intents with their job's owner, which routing needs, oldest first. */
export async function openIntents(): Promise<OpenIntent[]> {
  return db
    .select({ intent: intents, owner: jobs.machine_id })
    .from(intents)
    .leftJoin(jobs, eq(jobs.id, intents.job_id))
    .where(isNull(intents.handled_at))
    .orderBy(asc(intents.created_at));
}

/** Puts open intents on the serial queue, each through its kind's handler. */
export function intentDispatcher(ctx: RunnerContext, registry: ReadonlyMap<string, IntentDefinition>) {
  const inProgress = new Set<string>();
  const me = ctx.machine.id;

  async function runIntent(definition: IntentDefinition, intent: IntentRow) {
    if (!(await leaseIntent(intent.id, me))) return { id: intent.id, skipped: "leased by another machine" };
    const latencyMs = Date.now() - intent.created_at.getTime();
    const result = await definition.run(intent, ctx).catch((error: unknown) => ({ error: String(error) }));
    // A failed intent stays open and the timer retries it, so a source or T3 hiccup cannot eat a
    // stop. After its kind's attempts it is closed with the error kept in result.
    const failed = "error" in result;
    const attempts = intent.attempts + 1;
    await db
      .update(intents)
      .set({
        attempts,
        handled_at: failed && attempts < definition.attempts ? null : new Date(),
        // 30 s, 1 min, 2 min, ... then every 30 min: about a day of retries before it gives up.
        retry_at: failed ? new Date(Date.now() + Math.min(30_000 * 2 ** (attempts - 1), 1_800_000)) : null,
        result: JSON.stringify(result).slice(0, 2000),
        // A retry may go to any machine the route allows; a handled intent keeps the one that handled it.
        leased_by: failed ? null : me,
        lease_until: null,
      })
      .where(and(eq(intents.id, intent.id), eq(intents.leased_by, me)));
    return { id: intent.id, job: intent.job_id, latencyMs, attempts, ...definition.loggable(result) };
  }

  /**
   * A broadcast runs once per machine; the receipt is taken first, so a replay on this machine only
   * tries to close it. It stays open until every online machine has a receipt, or it expires.
   */
  async function runBroadcast(definition: IntentDefinition, intent: IntentRow) {
    const fresh = await receiptIntent(intent.id, me);
    const result = fresh ? await definition.run(intent, ctx).catch((error: unknown) => ({ error: String(error) })) : undefined;
    if (fresh) await recordReceipt(intent.id, me, result);
    await closeBroadcast(intent.id);
    return { id: intent.id, receipt: fresh ? "taken" : "already taken", ...result };
  }

  function take(rows: readonly OpenIntent[]) {
    for (const { intent, owner } of rows) {
      if (intent.handled_at || inProgress.has(intent.id)) continue;
      // Every later snapshot repeats the open intents; a failed one waits for its retry time.
      if (intent.retry_at && intent.retry_at.getTime() > Date.now()) continue;
      // A kind this runner has no handler for, written by a newer checkout, waits for a runner that has one.
      const definition = registry.get(intent.kind);
      if (!definition) continue;
      const delivery = deliveryFor(definition.kind, owner, me, ctx.hasPush());
      if (delivery === "skip") continue;
      // The lease decides; this only spares a queue step while a lease is live.
      if (delivery === "lease" && intent.lease_until && intent.lease_until.getTime() > Date.now()) continue;
      inProgress.add(intent.id);
      const step: () => Promise<unknown> = delivery === "receipt" ? () => runBroadcast(definition, intent) : () => runIntent(definition, intent);
      // Cleared once the queue is done with the step, even if the step timed out and still runs.
      void ctx.interactive(`intent:${intent.kind}`, step).finally(() => inProgress.delete(intent.id));
    }
  }

  /** Reads the open intents and takes them: at startup, on each tick, and on each realtime snapshot. */
  return () => openIntents().then(take, (error: unknown) => ctx.log("takeIntents:error", errorDetail(error)));
}
