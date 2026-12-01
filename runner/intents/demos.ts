import { stopDemo, startDemo, reconcileDemos } from "../demos";
import { defineIntent } from "../intents";
import { defineStep, type Plugin } from "../plugin";

// Review demo: the panel records start_demo and stop_demo for a job, and its runner runs or stops
// the PR head on this machine (runner/demos.ts). Each tick stops the demos of jobs that merged or
// closed and records the ones whose process is gone.

export const demoIntents = {
  name: "demos",
  intents: [
    defineIntent({ kind: "start_demo", handle: (intent) => startDemo(intent.job_id!) }),
    defineIntent({ kind: "stop_demo", handle: (intent) => stopDemo(intent.job_id!, "Stopped from the panel.") }),
  ],
  steps: [defineStep({ name: "demos", after: ["pullRequests"], run: () => reconcileDemos() })],
} satisfies Plugin;
