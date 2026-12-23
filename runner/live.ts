import { createRealtime } from "@neon/realtime/server";
import { drizzleAdapter } from "@neon/realtime-drizzle";
import { asc, eq, getTableColumns, isNull } from "drizzle-orm";
import { db } from "../db/client";
import { intents, jobs } from "../db/schema";
import { stopDeliverable } from "./binding";
import type { RunnerContext } from "./context";
import * as ops from "./ops";
import { keepSubscribed } from "./realtime";

/** Only what the listener below reads: Realtime sends every column of a changed row, and all rows on each reconnect. */
const watchedColumns = {
  id: jobs.id,
  stage: jobs.stage,
  stage_event_id: jobs.stage_event_id,
  synced_event_id: jobs.synced_event_id,
  stop_event_id: jobs.stop_event_id,
  stop_sent_to: jobs.stop_sent_to,
  t3_thread_id: jobs.t3_thread_id,
};

/**
 * The runner's Neon Realtime subscriptions. Realtime does not promise every change, so a snapshot
 * is read as the current state: open intents are taken, and this machine's jobs whose stage has not
 * reached their source yet get a write-back. An intent snapshot only says something changed; the
 * intents are read again with their job's owner, which routing needs.
 */
export function liveUpdates(ctx: RunnerContext, takeIntents: () => Promise<void>) {
  const connect = () =>
    createRealtime({
      url: process.env.NEON_REALTIME_URL!,
      secret: process.env.NEON_REALTIME_SECRET!,
      db: new URL(process.env.DATABASE_URL!).pathname.slice(1),
      adapter: drizzleAdapter(),
      logLevel: "warn",
      logger: (entry) => ctx.log("realtime:diagnostic", { diagnostic: entry.event, ...("error" in entry && { error: String(entry.error) }) }),
    });

  async function subscribe(realtime: ReturnType<typeof connect>) {
    const intentsLive = await realtime.subscribe(
      db.select(getTableColumns(intents)).from(intents).where(isNull(intents.handled_at)).orderBy(asc(intents.created_at)),
    );
    intentsLive.onChange((snapshot) => {
      if (snapshot.status === "live") void takeIntents();
    });
    const jobsLive = await realtime.subscribe(db.select(watchedColumns).from(jobs).where(eq(jobs.machine_id, ctx.machine.id)));
    jobsLive.onChange((snapshot) => {
      if (snapshot.status !== "live") return;
      const rows = snapshot.data ?? [];
      if (rows.some((i) => i.stage_event_id && i.stage_event_id !== i.synced_event_id)) {
        void ctx.interactive("writeBack", ctx.writeBack);
      }
      // A thread's own session start can bind it (ingest), outside bindThread; deliver its stop now.
      if (rows.some(stopDeliverable)) void ctx.interactive("deliverStops", () => ops.deliverStops());
    });
    return [intentsLive, jobsLive];
  }

  return keepSubscribed({
    connect,
    subscribe,
    log: (detail) => ctx.log("realtime", detail),
    schedule: (run, ms) => void setTimeout(run, ms),
  });
}
