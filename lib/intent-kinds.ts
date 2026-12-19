// The intent kinds as plain data. The panel and the ingest Function write intents and run in other
// processes, so they read the kinds from here and never import runner code. Each kind's handler
// lives in runner/intents/ and is enabled in factory.plugins.ts; the runner refuses to start while
// a kind here has no handler.

/**
 * Which machine acts on an intent. A job belongs to the machine in jobs.machine_id: only that
 * machine can reach its T3 thread, its worktree and its transcripts.
 *
 *   any        one machine, whichever leases it first; a claim ends in claimLaunch's compare-and-set
 *   owner      the job's machine; a job no machine holds yet goes to any machine
 *   broadcast  every machine once, each recording its own intent_receipts row
 *   push       one machine with the VAPID keys; the others leave it alone
 */
export type IntentRoute = "any" | "owner" | "broadcast" | "push";

/** A kind's route, and how often a failing intent of that kind is tried before it is closed with its error. */
export type IntentKindSpec = { readonly route: IntentRoute; readonly attempts: number };

/**
 * A pairing link is asked for by someone watching the panel, so it fails at once rather than
 * retrying for a day; so does an approval after a few tries, since the owner sees the error and can
 * approve again. A GitHub review that waits on its job gives up after REVIEW_WAIT_MS, so its tries
 * outlast that day.
 */
export const BUILTIN_INTENT_KINDS = {
  claim: { route: "any", attempts: 50 },
  stop: { route: "owner", attempts: 50 },
  answer: { route: "owner", attempts: 50 },
  merged: { route: "owner", attempts: 50 },
  recheck_conflicts: { route: "broadcast", attempts: 50 },
  open_t3: { route: "owner", attempts: 1 },
  approve_merge: { route: "owner", attempts: 3 },
  request_changes: { route: "owner", attempts: 60 },
  close_job: { route: "owner", attempts: 50 },
  // Each try may start an onboarding sandbox; a repo that keeps failing shows why on its row.
  onboard_repo: { route: "any", attempts: 10 },
  rebuild_repo_image: { route: "any", attempts: 10 },
  repo_push: { route: "any", attempts: 20 },
  // The owner sees the error on the inbox item and can retry again.
  retry_stop: { route: "owner", attempts: 3 },
  // The owner sees the error on the inbox item and can retry again.
  retry_job: { route: "any", attempts: 3 },
  // The owner watches Settings for the outcome and can send another.
  push_test: { route: "push", attempts: 1 },
  // Try demo runs on the job's machine; the owner sees a failure on the job and can try again.
  start_demo: { route: "owner", attempts: 1 },
  stop_demo: { route: "owner", attempts: 3 },
  // A backlog issue has no machine yet; the owner sees the error on the inbox item and can press again.
  queue_issue: { route: "any", attempts: 3 },
  complete_blocker: { route: "any", attempts: 3 },
  // A digest's archive suggestion has no job; the owner sees the error on the digest and can press again.
  archive_issue: { route: "any", attempts: 3 },
} as const satisfies Record<string, IntentKindSpec>;

/** The kinds a mod adds, one line each, such as `deploy_preview: { route: "owner", attempts: 3 }`. */
const MOD_INTENT_KINDS = {} as const satisfies Record<string, IntentKindSpec>;

export type BuiltinIntentKind = keyof typeof BUILTIN_INTENT_KINDS;
export type IntentKind = BuiltinIntentKind | keyof typeof MOD_INTENT_KINDS;

export const INTENT_KINDS: Readonly<Record<IntentKind, IntentKindSpec>> = { ...BUILTIN_INTENT_KINDS, ...MOD_INTENT_KINDS };

export const isIntentKind = (kind: string): kind is IntentKind => Object.hasOwn(INTENT_KINDS, kind);

/**
 * The check every writer of an intent makes. intents.kind is plain text, so a mod adds a kind
 * without a migration; this keeps what lands there to the kinds a runner has a handler for.
 */
export function knownIntentKind(kind: string): IntentKind {
  if (!isIntentKind(kind)) throw new Error(`unknown intent kind ${JSON.stringify(kind)}`);
  return kind;
}
