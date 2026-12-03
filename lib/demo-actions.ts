import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import * as schema from "@/db/schema";
import { intents, jobs } from "@/db/schema";
import { isOwner, type SessionUser } from "@/lib/auth/owner";
import { DEMO_ACTIONS, demoRefusal, isDemoLive, parseDemo, type DemoAction, type DemoTarget } from "@/lib/demo";
import { knownIntentKind } from "@/lib/intent-kinds";
import type { JobId } from "@/lib/sources/shapes";

// The panel's half of Try demo: it records the intent for the job's runner and marks the demo
// starting or stopping, so the button shows the request at once. The runner writes every other state.

export type DemoDeps = {
  db: NodePgDatabase<typeof schema>;
  user: () => Promise<SessionUser | null | undefined>;
  now?: () => Date;
};

export type DemoRequest = { ok: true } | { ok: false; message: string };

/**
 * Asks the job's runner to start (or restart at the PR's current head) or stop its demo. A start
 * with target main runs the repo's default branch head on the job's runner instead.
 */
export async function requestDemo(deps: DemoDeps, jobId: JobId, action: DemoAction, target: DemoTarget = "job"): Promise<DemoRequest> {
  if (!isOwner(await deps.user())) return { ok: false, message: "Only the factory owner can run a demo." };
  const now = (deps.now ?? (() => new Date()))();
  return deps.db.transaction(async (tx) => {
    const [job] = await tx.select().from(jobs).where(eq(jobs.id, jobId)).for("update");
    if (!job) return { ok: false, message: `No job ${jobId}.` };
    const demo = parseDemo(job.demo);
    if (action === "start") {
      const refusal = demoRefusal(job);
      if (refusal) return { ok: false, message: refusal };
      if (demo?.status === "starting") return { ok: false, message: "The demo is already starting." };
    } else if (!isDemoLive(demo)) {
      return { ok: false, message: "No demo is running for this job." };
    }
    await tx.insert(intents).values({
      id: `panel:${DEMO_ACTIONS[action]}:${randomUUID()}`,
      kind: knownIntentKind(DEMO_ACTIONS[action]),
      job_id: job.id,
      ...(action === "start" && target === "main" && { detail: "main" }),
      created_at: now,
    });
    await tx
      .update(jobs)
      .set({
        demo:
          action === "start"
            ? { status: "starting", requestedAt: now.toISOString() }
            : { status: "stopping", requestedAt: now.toISOString(), ...(demo?.status === "running" && { machine: demo.machine }) },
      })
      .where(eq(jobs.id, job.id));
    return { ok: true };
  });
}
