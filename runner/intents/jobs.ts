import { and, eq, like, lt, sql } from "drizzle-orm";
import { db } from "../../db/client";
import { intents } from "../../db/schema";
import { PAIRING_TTL_MINUTES, type PairingResult } from "../../lib/t3-pairing";
import { defineIntent } from "../intents";
import { openT3 } from "../lifecycle";
import * as ops from "../ops";
import type { Plugin } from "../plugin";

// A job's life from its source and GitHub: claim, stop, answer, merge, conflict recheck, and the
// panel's T3 pairing link. Each handler reaches a source only where it needs one, so a source
// outage does not block the rest.

/** An open_t3 result as the runner logs it: a pairing link only ever goes to the intent row. */
export function loggablePairing(result: object) {
  if (!("pairUrl" in result)) return result;
  return { pairing: "minted", expiresAt: (result as Extract<PairingResult, { pairUrl: string }>).expiresAt };
}

/** Clears pairing links the panel never took once their token has expired. */
export async function expirePairings() {
  const cleared = await db
    .update(intents)
    .set({ result: JSON.stringify({ cleared: "expired" } satisfies PairingResult) })
    .where(
      and(
        eq(intents.kind, "open_t3"),
        like(intents.result, '%"pairUrl"%'),
        lt(intents.handled_at, sql`now() - make_interval(mins => ${PAIRING_TTL_MINUTES})`),
      ),
    )
    .returning({ id: intents.id });
  return cleared.length;
}

export const jobIntents = {
  name: "jobs",
  intents: [
    defineIntent({
      kind: "claim",
      handle: async (_, ctx) => ({ claimed: ctx.held() ?? (await ops.claim()), ...(await ctx.launchAndAnnounce()) }),
    }),
    defineIntent({
      kind: "stop",
      handle: async (intent) => ({ stop: await ops.stopJob(intent.job_id!, intent.detail ?? "stopped in its source") }),
    }),
    defineIntent({
      kind: "answer",
      handle: async (_, ctx) => ({
        resumed: await ops.resumeAnswered(),
        ...(await ctx.launchAndAnnounce()),
        synced: await ctx.writeBack(),
      }),
    }),
    defineIntent({
      kind: "merged",
      handle: async (_, ctx) => ({ merged: await ops.checkPullRequests(), synced: await ctx.writeBack() }),
    }),
    defineIntent({
      kind: "recheck_conflicts",
      handle: async (_, ctx) => ({ recheck: ctx.recheck.request() }),
    }),
    defineIntent({
      kind: "open_t3",
      handle: (intent) => openT3(intent.job_id!),
      loggable: loggablePairing,
    }),
  ],
} satisfies Plugin;
