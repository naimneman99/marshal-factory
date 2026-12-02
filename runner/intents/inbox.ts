import { approveDetailSchema, closeDetailSchema, feedbackDetailSchema, retryDetailSchema } from "../../lib/inbox";
import { closeJob, forwardReview, requestChanges, retryJob } from "../inbox";
import { defineIntent } from "../intents";
import { approveMerge } from "../merge-decision";
import { retryStop } from "../stops";
import type { Plugin } from "../plugin";

// What the owner asks for from the Needs you inbox, and a human's GitHub review. Their detail
// shapes live in lib/inbox.ts, where the panel writes them.

export const inboxIntents = {
  name: "inbox",
  intents: [
    defineIntent({
      kind: "approve_merge",
      detail: approveDetailSchema,
      handle: async (intent, ctx) => ({ approval: await approveMerge(intent.job_id!, intent.detail), synced: await ctx.writeBack() }),
    }),
    defineIntent({
      kind: "request_changes",
      detail: feedbackDetailSchema,
      handle: async (intent, ctx) => {
        const feedback = intent.detail;
        if (feedback.from === "panel") return { changes: await requestChanges(intent.job_id, feedback) };
        // A review its job can't take yet fails this try, so the intent stays open for the retry.
        const changes = await forwardReview(intent, feedback, ctx.machine.id);
        return "waiting" in changes ? { error: `waiting: ${changes.waiting}` } : { changes };
      },
    }),
    defineIntent({
      kind: "close_job",
      detail: closeDetailSchema,
      handle: async (intent, ctx) => ({ close: await closeJob(intent.job_id!, intent.detail), synced: await ctx.writeBack() }),
    }),
    defineIntent({
      kind: "retry_stop",
      handle: async (intent, ctx) => ({ retry: await retryStop(intent.job_id!), synced: await ctx.writeBack() }),
    }),
    defineIntent({
      kind: "retry_job",
      detail: retryDetailSchema,
      handle: async (intent, ctx) => {
        const attempt = await retryJob(intent.job_id!, intent.detail);
        return { attempt, ...("started" in attempt ? await ctx.launchAndAnnounce() : {}) };
      },
    }),
  ],
} satisfies Plugin;
