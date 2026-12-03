import { completeDetailSchema, queueDetailSchema } from "../../lib/backlog";
import { completeBlocker, queueIssue } from "../backlog";
import { defineIntent } from "../intents";
import type { Plugin } from "../plugin";

// The inbox's actions on backlog issues (lib/backlog.ts): Queue on one that is ready to start, and
// Mark done on an owner task that blocks one. Any runner takes them; the issue has no job yet.

export const backlogIntents = {
  name: "backlog",
  intents: [
    defineIntent({
      kind: "queue_issue",
      detail: queueDetailSchema,
      handle: async (intent, ctx) => {
        const queue = await queueIssue(intent.detail);
        return { queue, ...("claimed" in queue && queue.claimed ? await ctx.launchAndAnnounce() : {}) };
      },
    }),
    defineIntent({
      kind: "complete_blocker",
      detail: completeDetailSchema,
      handle: async (intent) => ({ complete: await completeBlocker(intent.detail) }),
    }),
  ],
} satisfies Plugin;
