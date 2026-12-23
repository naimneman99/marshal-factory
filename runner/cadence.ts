import { and, gt, inArray, isNull, or, sql } from "drizzle-orm";
import { db } from "../db/client";
import { intents, jobs, repoSettings } from "../db/schema";
import { stopOwedSql, stoppingSql } from "./binding";
import { IN_FLIGHT, mine } from "./jobs/shared";

// How often the runner's timer ticks: every tickSeconds while there is work to watch, and every
// idleTickSeconds while there is none. A tick queries the database, and a serverless one such as Neon
// bills for as long as something keeps it awake. Webhooks, answers and the panel's buttons arrive as
// intents through Realtime at any time, so an idle runner still reacts to them at once.

/** A job nobody is working on, such as one waiting for a review, still gets the short tick this long after it last moved. */
export const QUIET_AFTER_MS = 30 * 60_000;

/** Whether nothing here needs the short tick. Anything it misses is only later, by one idle tick. */
export async function nothingToWatch(now = Date.now()) {
  const quietSince = new Date(now - QUIET_AFTER_MS);
  const job = db
    .select({ one: sql`1` })
    .from(jobs)
    .where(
      and(
        or(await mine(), isNull(jobs.machine_id)),
        or(
          inArray(jobs.stage, IN_FLIGHT),
          gt(jobs.updated_at, quietSince),
          gt(jobs.stage_at, quietSince),
          stopOwedSql,
          stoppingSql,
          sql`${jobs.merge_decision}->'watch'->>'state' = 'watching'`,
          // A running or hibernated sandbox bills or holds a login until the tick settles it.
          sql`${jobs.sandbox_id} is not null`,
        ),
      ),
    );
  const intent = db.select({ one: sql`1` }).from(intents).where(isNull(intents.handled_at));
  const onboarding = db
    .select({ one: sql`1` })
    .from(repoSettings)
    .where(or(sql`${repoSettings.onboarding_detail} ?| array['run', 'bugbotProbe']`, inArray(repoSettings.onboarding_state, ["building", "rebuilding"])));
  const { rows } = await db.execute<{ busy: boolean }>(sql`select exists ${job} or exists ${intent} or exists ${onboarding} as busy`);
  return !rows[0]!.busy;
}
