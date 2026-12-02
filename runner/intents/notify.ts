import { z } from "zod";
import { defineIntent } from "../intents";
import { notify, pushFromEnv, sendPushTest } from "../notify";
import type { Plugin } from "../plugin";

// The Web Push notifier: Settings' test notification, and the pass that sends what the inbox and
// the jobs' events call for. Both need this runner's VAPID keys; without them neither does anything.

export const webPush = {
  name: "web-push",
  intents: [
    defineIntent({
      kind: "push_test",
      // sendPushTest checks the detail's shape itself.
      detail: z.unknown(),
      handle: (intent) => sendPushTest(intent.detail),
    }),
  ],
  passes: [
    {
      name: "notify",
      // After the tick's merge decisions and stop checks, so the inbox it reads is this tick's; its own
      // step, so a slow push service delays nothing. A --once run sends what is due too.
      on: ["tick", "once"],
      enabled: () => pushFromEnv() !== null,
      run: () => notify(),
    },
  ],
} satisfies Plugin;
