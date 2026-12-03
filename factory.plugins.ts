import { backlogIntents } from "./runner/intents/backlog";
import { demoIntents } from "./runner/intents/demos";
import { inboxIntents } from "./runner/intents/inbox";
import { jobIntents } from "./runner/intents/jobs";
import { webPush } from "./runner/intents/notify";
import { repoIntents } from "./runner/intents/repos";
import type { MustBeNever, Plugin, Unhandled } from "./runner/plugin";
import { timer } from "./runner/steps";

// What the runner runs: every intent handler, tick step and pass comes from a plugin listed here.
// A mod is one more file and one more line; see "Extending the factory" in the README. Only the
// runner imports this file.

export const plugins = [
  jobIntents,
  inboxIntents,
  // Queue and Mark done on the inbox's backlog issues.
  backlogIntents,
  repoIntents,
  // Try demo: runs a job's PR head or merge commit on this machine until the owner stops it.
  demoIntents,
  // The tick's steps, the onboarding pass and the startup label sync.
  timer,
  // Settings' test notification and the notify pass; idle on a runner without the VAPID keys.
  webPush,
] satisfies Plugin[];

/** A built-in intent kind without a handler above fails to compile here, naming the kind. */
export type UnhandledBuiltinIntents = MustBeNever<Unhandled<typeof plugins>>;
