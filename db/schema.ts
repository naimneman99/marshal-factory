import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  customType,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { STAGES } from "../lib/events";
import type { Activity } from "../lib/activity";
import type { MergeAssessment } from "../lib/assessment";
import type { DemoRecord } from "../lib/demo";
import type { CheckSource, EvidenceCheck, EvidenceSummary, Producer } from "../lib/evidence";
import type { Effort } from "../lib/harness";
import { DEFAULT_ROUTING, type Routing } from "../lib/routing";
import { DEFAULT_EXECUTION, type Execution } from "../lib/execution";
import type { Autonomy, MergeDecision } from "../lib/merge-decision";
import type { NotificationConfig, PushScope } from "../lib/notifications";
import type { ScreenshotType } from "../lib/screenshots";
import { ONBOARDING_STATES, type OnboardingDetail } from "../lib/onboarding";
import type { IntentKind } from "../lib/intent-kinds";
import type { JobId, JobSource } from "../lib/sources/shapes";
import type { StopRecord } from "../lib/stop";
import type { TicketRecord } from "../lib/ticket-overrides";
import type { UsageLimitRecord } from "../lib/usage-limit";
import type { Blocker } from "../lib/backlog";
import type { PackSection } from "../lib/context-pack";
import type { SourcePerson } from "../lib/sources/types";
import type { DigestFacts, DigestKept, DigestNarrative } from "../lib/digest";

// Keys equal column names: the Neon Realtime Drizzle adapter requires it.
// Token counters are float8 because int8 and numeric reach live subscribers as strings.

export const runStatus = pgEnum("run_status", ["active", "idle", "ended"]);
export const runStage = pgEnum("run_stage", STAGES);
export const agentStatus = pgEnum("agent_status", [
  "running",
  "completed",
  "failed",
]);

const ts = (name: string) => timestamp(name, { withTimezone: true });

const tokens = () => ({
  input_tokens: doublePrecision("input_tokens").notNull().default(0),
  output_tokens: doublePrecision("output_tokens").notNull().default(0),
  cache_read_tokens: doublePrecision("cache_read_tokens").notNull().default(0),
  cache_write_tokens: doublePrecision("cache_write_tokens")
    .notNull()
    .default(0),
  /** The part of cache_write_tokens written with the 1-hour TTL, priced higher. */
  cache_write_1h_tokens: doublePrecision("cache_write_1h_tokens").notNull().default(0),
});

export const events = pgTable(
  "events",
  {
    event_id: text("event_id").primaryKey(),
    session_id: text("session_id").notNull(),
    kind: text("kind").notNull(),
    at: ts("at").notNull(),
    // Set on stage events, so a job's stage history spans every session that worked on it.
    job_key: text("job_key"),
    payload: jsonb("payload").notNull(),
    /** Why ingest refused this stage event; null when the job and the run took it. */
    refusal: text("refusal"),
  },
  (t) => [
    index("events_session_at_idx").on(t.session_id, t.at),
    index("events_job_key_idx").on(t.job_key),
  ],
);

export const runs = pgTable(
  "runs",
  {
    session_id: text("session_id").primaryKey(),
    cwd: text("cwd"),
    repo: text("repo"),
    branch: text("branch"),
    job_key: text("job_key"),
    t3_thread_id: text("t3_thread_id"),
    title: text("title"),
    status: runStatus("status").notNull().default("active"),
    stage: runStage("stage"),
    // Stage moves on its own clock: a stage report can land after a later turn_stop.
    stage_at: ts("stage_at"),
    stage_summary: text("stage_summary"),
    question: text("question"),
    pr_url: text("pr_url"),
    transcript_path: text("transcript_path"),
    started_at: ts("started_at").notNull(),
    last_event_at: ts("last_event_at").notNull(),
    model: text("model"),
    ...tokens(),
  },
  (t) => [index("runs_last_event_at_idx").on(t.last_event_at)],
);

export const agents = pgTable(
  "agents",
  {
    tool_use_id: text("tool_use_id").primaryKey(),
    session_id: text("session_id").notNull(),
    agent_id: text("agent_id").unique(),
    parent_agent_id: text("parent_agent_id"),
    subagent_type: text("subagent_type"),
    description: text("description"),
    model: text("model"),
    /** The reasoning effort the agent ran at, as the Agent call or its transcript's meta file named it. */
    effort: text("effort"),
    status: agentStatus("status").notNull().default("running"),
    started_at: ts("started_at").notNull(),
    ended_at: ts("ended_at"),
    ...tokens(),
  },
  (t) => [index("agents_session_idx").on(t.session_id)],
);

/**
 * Where a session's tokens went: one row per transcript (the lead, agent_id "", or one subagent)
 * and stage × model × effort, from its transcript (lib/transcript.ts readUsage). Counts only rise.
 */
export const spendSlices = pgTable(
  "spend_slices",
  {
    session_id: text("session_id").notNull(),
    agent_id: text("agent_id").notNull().default(""),
    stage: text("stage").notNull(),
    model: text("model").notNull(),
    /** "" when the transcript does not say. */
    effort: text("effort").notNull(),
    turns: integer("turns").notNull().default(0),
    ...tokens(),
  },
  (t) => [
    primaryKey({ columns: [t.session_id, t.agent_id, t.stage, t.model, t.effort] }),
    index("spend_slices_session_idx").on(t.session_id),
  ],
);

/**
 * The people who share the factory, one runner each (factory.person names a runner's person; see
 * runner/person.ts). A ticket's assignee is matched to a row (lib/people.ts) and decides whose
 * runner works it: jobs.responsible_id. A row is created by its person's runner and never deleted.
 */
export const people = pgTable("people", {
  id: text("id").primaryKey(),
  /** Lower case, so an assignee's email matches without lower() on this side. */
  email: text("email").notNull().unique(),
  display_name: text("display_name").notNull(),
  /** The person's Linear user id, from the viewer of their runner's own API key; null until one is seen. */
  linear_user_id: text("linear_user_id").unique(),
  github_login: text("github_login"),
  created_at: ts("created_at").notNull(),
  updated_at: ts("updated_at").notNull(),
});

export const jobs = pgTable(
  "jobs",
  {
    id: text("id").primaryKey().$type<JobId>(),
    /** A key of SOURCES (lib/sources); text, so a new source needs no enum migration. */
    source: text("source").$type<JobSource>().notNull().default("linear"),
    external_id: text("external_id").notNull(),
    key: text("key").notNull().unique(),
    title: text("title").notNull(),
    url: text("url").notNull(),
    description: text("description"),
    repo: text("repo").notNull(),
    writeback: jsonb("writeback").notNull(),
    source_state: jsonb("source_state").notNull(),
    stage: runStage("stage").notNull().default("queued"),
    stage_at: ts("stage_at"),
    stage_summary: text("stage_summary"),
    question: text("question"),
    pr_url: text("pr_url"),
    /** The stage event the job's stage came from; write-back keys its source comment on it. */
    stage_event_id: text("stage_event_id"),
    synced_event_id: text("synced_event_id"),
    /** Reply ids already handed to a thread; the replay guard for resumes. */
    delivered_reply_ids: jsonb("delivered_reply_ids").$type<string[]>().notNull().default([]),
    answered_at: ts("answered_at"),
    answer: text("answer"),
    /** The question and answer a relaunched thread gets when the original thread is gone. */
    resume_context: text("resume_context"),
    /** Each retry after a failure is a new attempt on its own branch. */
    attempt: integer("attempt").notNull().default(1),
    /** Why the previous attempt failed; the next attempt's first message quotes it. */
    previous_failure: text("previous_failure"),
    /** The owner's note for one attempt, from Retry in the inbox. Keyed by attempt, so a later attempt ignores a stale note and the claim need not clear it. */
    attempt_note: jsonb("attempt_note").$type<{ attempt: number; text: string }>(),
    /** When the watchdog nudged a stuck run, and in which stage; cleared once the stage moves on. */
    nudged_at: ts("nudged_at"),
    nudged_stage: runStage("nudged_stage"),
    /** The thread a stop message reached; a stop recorded before the thread was known waits for it. */
    stop_sent_to: text("stop_sent_to"),
    /** The stop recorded for this attempt. A later stage, such as a merge, leaves it, so an owed stop is still sent. */
    stop_event_id: text("stop_event_id"),
    /** Where the attempt's stop is on its way to a verified end; see lib/stop.ts. Null for a job never stopped. */
    stop: jsonb("stop").$type<StopRecord>(),
    /** The PR head the factory last sent back to its thread because it conflicted with main. */
    conflict_head: text("conflict_head"),
    t3_thread_id: text("t3_thread_id"),
    machine_id: text("machine_id"),
    /** Whose runner may launch the job: its assignee's people row. Null for an unassigned ticket or an assignee who is nobody's, which any runner takes. */
    responsible_id: text("responsible_id").references(() => people.id, { onDelete: "set null" }),
    /** The T3 provider instance and model this attempt's thread was launched with; null before a launch. */
    provider: text("provider"),
    model: text("model"),
    /** The reasoning effort the thread was launched with; null when T3 chose it, or before a launch. */
    effort: text("effort").$type<Effort>(),
    /** The role routing this attempt's thread was launched with; null before a launch or for launches before it was kept. */
    routing: jsonb("routing").$type<Routing>(),
    /** Where this attempt's thread was launched; null before a launch and for launches recorded before it was kept. */
    execution: text("execution").$type<Execution>(),
    /** What the ticket's override labels asked for at launch and each fallback the runner took instead; see lib/ticket-overrides.ts. */
    ticket_overrides: jsonb("ticket_overrides").$type<TicketRecord>(),
    session_id: text("session_id"),
    /** The Modal sandbox this attempt runs in; null when it runs in the machine's own T3. */
    sandbox_id: text("sandbox_id"),
    /** The Modal image a hibernated sandbox was snapshotted to; set while the job waits with no sandbox running. */
    sandbox_snapshot: text("sandbox_snapshot"),
    /** The runner-side CODEX_HOME whose ChatGPT login the sandbox holds; one job per slot. */
    codex_slot: text("codex_slot"),
    /** The agent's assessment from its latest pr report on this attempt; rows from before confidence replaced the six checks lack it, so read it with parseAssessment. */
    merge_assessment: jsonb("merge_assessment").$type<MergeAssessment>(),
    /** The pr stage event merge_assessment came from; its screenshots are stored under it (job_screenshots). */
    assessment_event_id: text("assessment_event_id"),
    /** The runner's latest merge decision while the job sits in pr; see lib/merge-decision.ts. */
    merge_decision: jsonb("merge_decision").$type<MergeDecision>(),
    /** The latest evidence for the current attempt, without output; job_evidence keeps every commit's. See lib/evidence.ts. */
    evidence: jsonb("evidence").$type<EvidenceSummary>(),
    /** When the owner dismissed the job from the inbox; a failure newer than this shows again. */
    dismissed_at: ts("dismissed_at"),
    /** Review feedback already handed to the thread, from the panel or GitHub; the replay guard for request_changes. */
    delivered_feedback_ids: jsonb("delivered_feedback_ids").$type<string[]>().notNull().default([]),
    /** When the owner archived the finished job off the panel; a stage newer than this shows it again. See lib/archive.ts. */
    archived_at: ts("archived_at"),
    archived_by: text("archived_by"),
    /** The job's Try demo: its PR head or merge commit running on its runner's machine; see lib/demo.ts. Read it with parseDemo. */
    demo: jsonb("demo").$type<DemoRecord>(),
    /** The usage limit the run stopped on; see lib/usage-limit.ts. It applies only while its eventId is stage_event_id. */
    usage_limit: jsonb("usage_limit").$type<UsageLimitRecord>(),
    /** The required context-pack sections the issue lacks while its repo requires a brief (lib/context-pack.ts). A job with any is held: not announced, not launched, and shown in Needs you. */
    brief_missing: jsonb("brief_missing").$type<PackSection[]>(),
    claimed_at: ts("claimed_at").notNull(),
    updated_at: ts("updated_at").notNull(),
  },
  (t) => [
    index("jobs_claimed_at_idx").on(t.claimed_at),
    uniqueIndex("jobs_codex_slot_idx").on(t.codex_slot).where(sql`${t.codex_slot} is not null`),
    check("jobs_id_check", sql`${t.id} = ${t.source}::text || ':' || ${t.external_id}`),
  ],
);

/**
 * Who holds each Codex login slot: a job or an onboarding agent run. The slot is the primary key,
 * so one holder at a time across both. Triggers from migration 0032 keep it in step with
 * jobs.codex_slot and a repo's onboarding_detail run slot: setting either to a slot someone else
 * holds fails with a unique violation, and clearing it releases the slot. Onboarding records its
 * agent run with the slot before it creates the sandbox; see runner/onboarding.ts.
 */
export const codexSlotLeases = pgTable(
  "codex_slot_leases",
  {
    slot: text("slot").primaryKey(),
    holder_kind: text("holder_kind").$type<"job" | "onboarding">().notNull(),
    /** The job's id, or the repo an onboarding run is for. */
    holder_id: text("holder_id").notNull(),
    leased_at: ts("leased_at").notNull().defaultNow(),
  },
  (t) => [check("codex_slot_leases_holder_kind_check", sql`${t.holder_kind} in ('job', 'onboarding')`)],
);

/**
 * The checks run at one commit of a job, from an evidence event (lib/evidence.ts). One row per job
 * and commit: a later run at the same commit replaces it, except that a run with uncommitted
 * changes never replaces a clean one, since it says nothing about the commit.
 */
export const jobEvidence = pgTable(
  "job_evidence",
  {
    job_key: text("job_key").notNull(),
    sha: text("sha").notNull(),
    attempt: integer("attempt").notNull(),
    repo: text("repo").notNull(),
    clean: boolean("clean").notNull(),
    producer: text("producer").$type<Producer>().notNull(),
    source: text("source").$type<CheckSource>().notNull(),
    checks: jsonb("checks").$type<EvidenceCheck[]>().notNull(),
    event_id: text("event_id").notNull(),
    recorded_at: ts("recorded_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.job_key, t.sha] }), index("job_evidence_job_recorded_idx").on(t.job_key, t.recorded_at)],
);

const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => "bytea" });

/**
 * One screenshot a pr report's assessment attached (lib/screenshots.ts), keyed by that stage event
 * and the file it names, so the panel finds the current assessment's images from jobs.stage_event_id.
 */
export const jobScreenshots = pgTable(
  "job_screenshots",
  {
    stage_event_id: text("stage_event_id").notNull(),
    file: text("file").notNull(),
    job_key: text("job_key").notNull(),
    content_type: text("content_type").$type<ScreenshotType>().notNull(),
    bytes: bytea("bytes").notNull(),
    event_id: text("event_id").notNull(),
    recorded_at: ts("recorded_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.stage_event_id, t.file] }), index("job_screenshots_job_idx").on(t.job_key)],
);

/**
 * The HTML playground a pr report's assessment attached (lib/playground.ts), keyed by that stage
 * event, so the panel finds the current assessment's playground from jobs.assessment_event_id.
 */
export const jobPlaygrounds = pgTable(
  "job_playgrounds",
  {
    stage_event_id: text("stage_event_id").primaryKey(),
    job_key: text("job_key").notNull(),
    file: text("file").notNull(),
    title: text("title").notNull(),
    html: text("html").notNull(),
    event_id: text("event_id").notNull(),
    recorded_at: ts("recorded_at").notNull(),
  },
  (t) => [index("job_playgrounds_job_idx").on(t.job_key)],
);

/** Every webhook delivery, keyed by its id, so a redelivery is recognised and changes nothing. */
export const webhookDeliveries = pgTable("webhook_deliveries", {
  delivery_id: text("delivery_id").primaryKey(),
  source: text("source").notNull(),
  event: text("event").notNull(),
  received_at: ts("received_at").notNull(),
  payload: jsonb("payload").notNull(),
});

/**
 * What a webhook asks the runner to do. Webhooks only record these; the runner acts on each one
 * through the same idempotent code its timer and startup reconcile use, then sets handled_at.
 * The panel records open_t3 itself; its result holds a one-time T3 pairing link until the panel
 * shows it or it expires. The inbox records approve_merge, request_changes and close_job; a
 * human's GitHub review records request_changes too. Their detail is JSON; see lib/inbox.ts.
 * The Repositories page records onboard_repo and rebuild_repo_image with the repo as detail; a push
 * to a default branch records repo_push with the repo and the changed files (lib/webhooks.ts).
 * Settings records push_test with the person as detail; a runner with the VAPID keys sends the test to their devices.
 * kind is text, not an enum, so a mod adds a kind without a migration; every writer checks it
 * against lib/intent-kinds.ts.
 */
export const intents = pgTable(
  "intents",
  {
    id: text("id").primaryKey(),
    kind: text("kind").$type<IntentKind>().notNull(),
    job_id: text("job_id").$type<JobId>(),
    pr_url: text("pr_url"),
    detail: text("detail"),
    created_at: ts("created_at").notNull(),
    handled_at: ts("handled_at"),
    attempts: integer("attempts").notNull().default(0),
    retry_at: ts("retry_at"),
    result: text("result"),
    /** The machine working on the intent; another machine may take it once lease_until has passed. */
    leased_by: text("leased_by"),
    lease_until: ts("lease_until"),
  },
  (t) => [index("intents_open_idx").on(t.handled_at, t.created_at)],
);

/** One row per machine that handled a broadcast intent, so each machine acts on it exactly once. */
export const intentReceipts = pgTable(
  "intent_receipts",
  {
    intent_id: text("intent_id")
      .notNull()
      .references(() => intents.id, { onDelete: "cascade" }),
    machine_id: text("machine_id").notNull(),
    handled_at: ts("handled_at").notNull(),
    result: text("result"),
  },
  (t) => [primaryKey({ columns: [t.intent_id, t.machine_id] })],
);

export const machines = pgTable("machines", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  last_seen_at: ts("last_seen_at").notNull(),
  heartbeat: jsonb("heartbeat").notNull(),
  inventory: jsonb("inventory"),
  inventory_at: ts("inventory_at"),
  /** What the runner's queue is doing, kept within about a second by the runner's activity writer (lib/activity.ts). */
  activity: jsonb("activity").$type<Activity>(),
  /** Who the machine's runner works for (factory.person), set at its startup; null for a runner that names nobody. */
  person_id: text("person_id").references(() => people.id, { onDelete: "set null" }),
});

/** Factory-wide settings the panel edits; the one row has id "factory". */
export const settings = pgTable("settings", {
  id: text("id").primaryKey(),
  /** The T3 provider instance new threads start on. */
  provider: text("provider").notNull(),
  model: text("model").notNull(),
  /** The reasoning effort new threads start with; null leaves it to T3. Only a harness whose driver takes one has it (lib/harness.ts). */
  effort: text("effort").$type<Effort>(),
  /** Where runners start new threads; see lib/execution.ts. */
  execution: text("execution").$type<Execution>().notNull().default(DEFAULT_EXECUTION),
  /** The model and effort each factory role's subagents run on; see lib/routing.ts. */
  routing: jsonb("routing").$type<Routing>().notNull().default(DEFAULT_ROUTING),
  updated_at: ts("updated_at").notNull(),
  /** The owner's email. */
  updated_by: text("updated_by").notNull(),
});

/** Which events notify a person and their quiet hours, one row per person; see lib/notifications.ts. */
export const notificationSettings = pgTable("notification_settings", {
  person_id: text("person_id")
    .primaryKey()
    .references(() => people.id, { onDelete: "cascade" }),
  /** Read with parseNotificationConfig, so a row saved by an older panel still parses. */
  config: jsonb("config").$type<NotificationConfig>().notNull(),
  updated_at: ts("updated_at").notNull(),
});

/**
 * A browser that receives Web Push notifications for its person (lib/notify.ts routes events to
 * them). The endpoint is the device; a push service answering 404 or 410 for it means the browser
 * dropped the subscription, and the row goes with it.
 */
export const pushSubscriptions = pgTable(
  "push_subscriptions",
  {
    id: text("id").primaryKey(),
    person_id: text("person_id")
      .notNull()
      .references(() => people.id, { onDelete: "cascade" }),
    endpoint: text("endpoint").notNull().unique(),
    /** The browser's public key and auth secret the payload is encrypted with. */
    keys: jsonb("keys").$type<{ p256dh: string; auth: string }>().notNull(),
    user_agent: text("user_agent"),
    /** A short name from the user agent, such as "iPhone · Safari". */
    device: text("device").notNull(),
    /** The person's jobs and unassigned ones, or every job. */
    scope: text("scope").$type<PushScope>().notNull().default("mine"),
    created_at: ts("created_at").notNull(),
    last_success_at: ts("last_success_at"),
    /** Sends that failed in a row; at MAX_FAILURES the device is skipped until it is enabled again or a test reaches it. */
    failed_count: integer("failed_count").notNull().default(0),
  },
  (t) => [index("push_subscriptions_person_idx").on(t.person_id), check("push_subscriptions_scope_check", sql`${t.scope} in ('mine', 'all')`)],
);

/**
 * One row per event and device, inserted as `sending` before the push goes out, so a re-tick, a
 * restart or the other partner's runner never sends it twice: the insert is the lock. A row a dead
 * runner left `sending` is sent again after a while; the event id is the notification's tag, so
 * a device that already showed it replaces it rather than showing two.
 */
export const pushDeliveries = pgTable(
  "push_deliveries",
  {
    event_id: text("event_id").notNull(),
    subscription_id: text("subscription_id")
      .notNull()
      .references(() => pushSubscriptions.id, { onDelete: "cascade" }),
    job_id: text("job_id").$type<JobId>().notNull(),
    state: text("state").$type<"sending" | "sent">().notNull(),
    created_at: ts("created_at").notNull(),
    sent_at: ts("sent_at"),
  },
  (t) => [
    primaryKey({ columns: [t.event_id, t.subscription_id] }),
    index("push_deliveries_created_idx").on(t.created_at),
    check("push_deliveries_state_check", sql`${t.state} in ('sending', 'sent')`),
  ],
);

export const onboardingState = pgEnum("onboarding_state", ONBOARDING_STATES);

/**
 * The repositories the factory works in, and per repo its merge policy and launch defaults; see
 * lib/repositories.ts. A repo with no row merges nothing and runs on Settings.
 */
export const repoSettings = pgTable(
  "repo_settings",
  {
    /** The GitHub full name, owner/name. */
    repo: text("repo").primaryKey(),
    /** The name the panel and the Repository label show; null means the name part of repo. */
    display_name: text("display_name"),
    /** Where an issue without a Repository label goes; at most one row, and it must be enabled. */
    is_default: boolean("is_default").notNull().default(false),
    /** A disabled repo takes no new jobs; a Repository label naming it goes to the default. */
    enabled: boolean("enabled").notNull().default(true),
    /** The T3 provider instance this repo's jobs start on without a Harness label; null means Settings. */
    provider: text("provider"),
    /** The reasoning effort this repo's jobs start with; null means Settings' effort when the repo keeps Settings' harness, and T3's default otherwise. */
    effort: text("effort").$type<Effort>(),
    /** Where this repo's jobs run without a Runs on label; null means Settings. */
    execution: text("execution").$type<Execution>(),
    autonomy: text("autonomy").$type<Autonomy>().notNull().default("off"),
    /** Whether a PR waits for and is held to Bugbot's review. Off unless turned on, or onboarding sees Bugbot review the recipe PR: Bugbot is a paid Cursor plan. */
    require_bugbot: boolean("require_bugbot").notNull().default(false),
    /** The key prefix of this repo's GitHub issues, as CMP in CMP-42; null keys them GH-<name>-<n>. Unique, as keys are across sources. */
    key_prefix: text("key_prefix"),
    /** Queue a backlog issue of this repo by itself once every blocker is done; see lib/backlog.ts. */
    queue_when_unblocked: boolean("queue_when_unblocked").notNull().default(false),
    /** Hold an issue whose context pack lacks a required section until the issue has it; see docs/context-pack.md. */
    require_brief: boolean("require_brief").notNull().default(false),
    /** Where onboarding stands (lib/onboarding.ts); null for a repo registered before onboarding existed. */
    onboarding_state: onboardingState("onboarding_state"),
    /** The recipe, its PR, check results, secret names (never values), the warm image and any run in flight. */
    onboarding_detail: jsonb("onboarding_detail").$type<OnboardingDetail>(),
    onboarding_started_at: ts("onboarding_started_at"),
    /** When onboarding_state last changed. */
    onboarding_at: ts("onboarding_at"),
    updated_at: ts("updated_at").notNull(),
    updated_by: text("updated_by").notNull(),
  },
  (t) => [
    uniqueIndex("repo_settings_one_default_idx").on(t.is_default).where(sql`${t.is_default}`),
    uniqueIndex("repo_settings_key_prefix_idx").on(t.key_prefix).where(sql`${t.key_prefix} is not null`),
    check("repo_settings_default_enabled_check", sql`not ${t.is_default} or ${t.enabled}`),
  ],
);

export const auditAction = pgEnum("audit_action", [
  "merge_requested",
  "merge_succeeded",
  "merge_failed",
  "sandbox_login_failed",
  "merge_decided",
  "override_fallback",
  "follow_up_filed",
  "review_dropped",
  "job_archived",
  "job_unarchived",
  "changes_requested",
  "answer_sent",
  "close_requested",
  "stop_retry_requested",
  "retry_requested",
  "job_dismissed",
]);
export const auditResult = pgEnum("audit_result", ["ok", "head_moved", "not_mergeable", "refused", "error"]);

/** Who asked the factory to change something outside it, and what happened. */
export const auditLog = pgTable(
  "audit_log",
  {
    id: text("id").primaryKey(),
    at: ts("at").notNull(),
    /** Who acted: the panel session's email, a GitHub reviewer, or the factory or a runner. */
    actor: text("actor").notNull(),
    action: auditAction("action").notNull(),
    job_id: text("job_id").notNull().$type<JobId>(),
    /** The PR URL. */
    target: text("target").notNull(),
    head_sha: text("head_sha").notNull(),
    /** Null on a request; set on its outcome. */
    result: auditResult("result"),
    /** GitHub's message, or why the panel refused. */
    detail: text("detail"),
  },
  (t) => [index("audit_log_job_at_idx").on(t.job_id, t.at)],
);

/**
 * The source's open issues of onboarded repos that are not queued, with what blocks each; the
 * runner replaces a source's rows on every refresh. See lib/backlog.ts.
 */
export const backlogIssues = pgTable(
  "backlog_issues",
  {
    /** `<source>:<external id>`, the id the issue's job would have. */
    id: text("id").primaryKey(),
    source: text("source").$type<JobSource>().notNull(),
    external_id: text("external_id").notNull(),
    key: text("key").notNull(),
    title: text("title").notNull(),
    url: text("url").notNull(),
    repo: text("repo").notNull(),
    /** The source's name for the issue's state, such as "Backlog". */
    state: text("state").notNull(),
    assignee: jsonb("assignee").$type<SourcePerson>(),
    /** Every issue that blocks this one, closed ones included. */
    blockers: jsonb("blockers").$type<Blocker[]>().notNull().default([]),
    /** Whose runner would work it: its assignee's people row, as for jobs; null for nobody's. */
    responsible_id: text("responsible_id").references(() => people.id, { onDelete: "set null" }),
    /** When the issue last became ready or needed the owner first; null while it is neither. A new occurrence is a new notification. */
    kind_at: ts("kind_at"),
    /** When a refresh last changed the row; one that finds it unchanged writes nothing. */
    seen_at: ts("seen_at").notNull(),
  },
  (t) => [index("backlog_issues_repo_idx").on(t.repo)],
);

/** Twice-daily comparison of the team's open issues with their jobs and PRs (lib/digest.ts, runner/digest.ts). */
export const digests = pgTable(
  "digests",
  {
    id: text("id").primaryKey(),
    /** The configured hour this digest is for, so a restart in the same slot writes no second row. */
    at: ts("at").notNull(),
    facts: jsonb("facts").$type<DigestFacts>().notNull(),
    /** Sonnet's brief over the facts, or why the digest is facts only; null while it is being written. */
    narrative: jsonb("narrative").$type<DigestNarrative>(),
    /** When the owner first read it; null while unread. */
    seen_at: ts("seen_at"),
    /** The archive suggestions the owner chose to keep, by issue key; later digests skip them for KEEP_DAYS. */
    kept: jsonb("kept").$type<DigestKept>().notNull().default({}),
  },
  (t) => [uniqueIndex("digests_at_idx").on(t.at)],
);

export type EventRow = typeof events.$inferSelect;
export type RunRow = typeof runs.$inferSelect;
export type AgentRow = typeof agents.$inferSelect;
export type SpendSliceRow = typeof spendSlices.$inferSelect;
export type JobRow = typeof jobs.$inferSelect;
export type IntentRow = typeof intents.$inferSelect;
export type { IntentKind };
export type MachineRow = typeof machines.$inferSelect;
export type PersonRow = typeof people.$inferSelect;
export type SettingsRow = typeof settings.$inferSelect;
export type BacklogIssueRow = typeof backlogIssues.$inferSelect;
export type DigestRow = typeof digests.$inferSelect;
export type RepoSettingsRow = typeof repoSettings.$inferSelect;
export type AuditRow = typeof auditLog.$inferSelect;
export type JobEvidenceRow = typeof jobEvidence.$inferSelect;
export type NotificationSettingsRow = typeof notificationSettings.$inferSelect;
export type PushSubscriptionRow = typeof pushSubscriptions.$inferSelect;
