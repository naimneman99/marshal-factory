// The factory's deterministic work. The runner calls these from webhook intents, its timer and
// its startup reconcile; every one of them is idempotent, so calling one twice changes nothing.
// Each acts only on this machine's jobs: another machine's thread, worktree and transcripts are
// out of reach here, so its own runner watches, bills, writes back and stops them.
//
// Each responsibility lives in its own module under runner/jobs/; this file only gathers their public
// names, so callers keep one import. The modules depend one way:
//
//   shared, messages, cleanup, usage, hosts      leaves (shared: mine, IN_FLIGHT, eachJob)
//   writeback        shared
//   pull-requests    shared, writeback
//   watchdog         shared
//   usage-limit      shared, watchdog
//   resume           shared, messages, lifecycle
//   claims           shared
//   stop-requests    shared, runner/stops.ts
//   launch-slots     shared, messages, stop-requests, lifecycle

export { config } from "./config";
export { threads } from "./threads";
export { ingestClient, postEvent } from "./ingest-client";
export { IN_FLIGHT } from "./jobs/shared";
export * from "./jobs/claims";
export * from "./jobs/cleanup";
export * from "./jobs/hosts";
export * from "./jobs/launch-slots";
export * from "./jobs/messages";
export * from "./jobs/pull-requests";
export * from "./jobs/resume";
export * from "./jobs/stop-requests";
export * from "./jobs/usage";
export * from "./jobs/usage-limit";
export * from "./jobs/watchdog";
export * from "./jobs/writeback";
