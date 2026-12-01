import type { JobRow, PushSubscriptionRow } from "../db/schema";
import { INBOX_KINDS, INBOX_LABELS, inboxItems, inboxReason, type InboxJob, type InboxKind } from "./inbox";
import { mergeDecisionSchema, type MergeDecision } from "./merge-decision";
import { inQuietHours, type NotificationConfig } from "./notifications";
import { parseStop } from "./stop";

// Notifications: which events notify, who hears about them and what a notification says. Pure, so
// the runner's pass (runner/notify.ts), the notifier behind it (lib/web-push.ts) and the
// regressions share the rules.
//
// An event is an inbox item (lib/inbox.ts) or an update the owners only hear about: a merge the
// factory did on its own, or a revert of one. Each event has a stable id, so each device hears
// about it once, and a notification for it carries the id as its tag.

export const NOTIFY_KINDS = ["question", "revert_failed", "stop_unconfirmed", "handover", "failed", "merged", "reverted"] as const;
export type NotifyKind = (typeof NOTIFY_KINDS)[number];

export const NOTIFY_TOGGLES = ["questions", "reviews", "failures", "reverts", "stops", "merges"] as const;
export type NotifyToggle = (typeof NOTIFY_TOGGLES)[number];

export const TOGGLE_LABELS: Record<NotifyToggle, string> = {
  questions: "Questions",
  reviews: "Reviews and handovers",
  failures: "Failures",
  reverts: "Reverts",
  stops: "Stops not confirmed",
  merges: "Merges by the factory",
};

export const TOGGLE_OF: Record<NotifyKind, NotifyToggle> = {
  question: "questions",
  handover: "reviews",
  failed: "failures",
  revert_failed: "reverts",
  reverted: "reverts",
  stop_unconfirmed: "stops",
  merged: "merges",
};

/** Sent during quiet hours too: main is red, or an agent may still be running and spending. */
export const URGENT: Record<NotifyKind, boolean> = {
  question: false,
  handover: false,
  failed: false,
  revert_failed: true,
  stop_unconfirmed: true,
  merged: false,
  reverted: false,
};

const EMOJI: Record<NotifyKind, string> = {
  question: "❓",
  handover: "👀",
  failed: "❌",
  revert_failed: "🚨",
  stop_unconfirmed: "⚠️",
  merged: "✅",
  reverted: "↩️",
};

const LABELS: Record<NotifyKind, string> = { ...INBOX_LABELS, merged: "Merged by the factory", reverted: "Reverted by the factory" };

/** An event older than this when the notifier first sees it is not sent: it is in the panel, and a notification is for what is new. */
export const NOTIFY_WINDOW_MS = 24 * 3_600_000;

const isInboxKind = (kind: NotifyKind): kind is InboxKind => (INBOX_KINDS as readonly string[]).includes(kind);

export type NotifyJob = InboxJob &
  Pick<JobRow, "id" | "source" | "title" | "url" | "repo" | "attempt" | "provider" | "question" | "stage_summary" | "answered_at" | "responsible_id" | "session_id">;

export type NotifyEvent<J extends NotifyJob = NotifyJob> = {
  id: string;
  kind: NotifyKind;
  job: J;
  at: Date;
  reason: string;
};

const parseDecision = (value: unknown): MergeDecision | null => mergeDecisionSchema.safeParse(value).data ?? null;

/** What tells one occurrence of a kind on a job from the next: a new question or failure is a new stage report. */
function occurrence(kind: InboxKind, job: NotifyJob) {
  if (kind === "stop_unconfirmed") return parseStop(job.stop)?.settledAt ?? "stop";
  return job.stage_at?.toISOString() ?? "stage";
}

export const eventId = (job: Pick<NotifyJob, "id" | "attempt">, kind: NotifyKind, occurs: string) => `${job.id}:${job.attempt}:${kind}:${occurs}`;

export function notifyEvents<J extends NotifyJob>(jobs: readonly J[]): NotifyEvent<J>[] {
  const events: NotifyEvent<J>[] = inboxItems(jobs).map((item) => ({
    id: eventId(item.job, item.kind, occurrence(item.kind, item.job)),
    kind: item.kind,
    job: item.job,
    at: item.at,
    reason: inboxReason(item),
  }));
  for (const job of jobs) {
    const decision = parseDecision(job.merge_decision);
    const merged = decision?.merged;
    if (!merged) continue;
    // A merge an owner approved was theirs to begin with; only the factory's own merges are news.
    if ((merged.via ?? "auto") === "auto") {
      events.push({ id: eventId(job, "merged", merged.sha), kind: "merged", job, at: new Date(merged.at), reason: `Merged into ${merged.base} as ${merged.sha.slice(0, 7)}.` });
    }
    const watch = decision.watch;
    if (watch?.state === "reverted") {
      events.push({
        id: eventId(job, "reverted", merged.sha),
        kind: "reverted",
        job,
        at: new Date(merged.at),
        reason: `${merged.base} went red after the merge${watch.failed.length > 0 ? ` (${watch.failed.join(", ")})` : ""}, so the factory reverted it.`,
      });
    }
  }
  return events;
}

// What could pass for a credential in an agent's summary or question; it never reaches a notification.
const SECRET_PATTERNS = [
  /xox[abposr]-[A-Za-z0-9-]{10,}/g,
  /xapp-[A-Za-z0-9-]{10,}/g,
  /gh[pousr]_[A-Za-z0-9]{20,}/g,
  /github_pat_[A-Za-z0-9_]{20,}/g,
  /sk-[A-Za-z0-9_-]{20,}/g,
  /lin_(?:api|oauth)_[A-Za-z0-9]{20,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
];

/** Replaces token-shaped strings and the given secret values with a marker. */
export function redact(text: string, secrets: readonly string[] = []) {
  let out = text;
  for (const secret of secrets) if (secret.length >= 8) out = out.split(secret).join("[redacted]");
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, "[redacted]");
  return out;
}

/** Environment variables whose values must never reach a notification, whatever an agent writes. */
const SECRET_NAME = /(TOKEN|SECRET|PASSWORD|PRIVATE_KEY|API_KEY|DATABASE_URL)/i;
export const secretValues = (env: Record<string, string | undefined>) => Object.entries(env).flatMap(([name, value]) => (value && SECRET_NAME.test(name) ? [value] : []));

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

const TITLE_MAX = 120;
const BODY_MAX = 300;

/**
 * What a device shows. The url is a path on the panel, resolved by the service worker against the
 * origin it was installed from, so the panel's address never has to be configured anywhere.
 */
export type Notice = { title: string; body: string; url: string; tag: string; urgent: boolean };

/** The panel page for an event: the inbox item while it needs someone, else the job's run on the jobs page. */
export function eventUrl(event: Pick<NotifyEvent, "kind" | "job">) {
  if (isInboxKind(event.kind)) return `/inbox?${new URLSearchParams({ job: event.job.key })}`;
  return event.job.session_id ? `/?${new URLSearchParams({ run: event.job.session_id })}` : "/";
}

export function renderNotice(event: Pick<NotifyEvent, "id" | "kind" | "job" | "reason">, secrets: readonly string[]): Notice {
  const clean = (text: string) => redact(text, secrets).replace(/\s+/g, " ").trim();
  return {
    title: clip(`${EMOJI[event.kind]} ${event.job.key} · ${clean(event.job.title)}`, TITLE_MAX),
    body: clip(`${LABELS[event.kind]}: ${clean(event.reason)}`, BODY_MAX),
    url: eventUrl(event),
    tag: event.id,
    urgent: URGENT[event.kind],
  };
}

/** What Settings' "Send test" shows on each of the person's devices. */
export const testNotice = (actor: string): Notice => ({
  title: "Marshal Factory",
  body: `Test sent by ${actor}. Notifications reach this device.`,
  url: "/settings#notifications",
  tag: "test",
  urgent: false,
});

/** A device that failed this many sends in a row gets nothing more until it is enabled again or a test reaches it. */
export const MAX_FAILURES = 5;

export type Recipient = Pick<PushSubscriptionRow, "id" | "person_id" | "scope" | "failed_count">;

/**
 * Whether a device hears about a job: the responsible person's devices do, everyone's do while the
 * job is no one's, and a device set to all jobs always does, so a partner can be the other's backup.
 */
export const reaches = (device: Pick<Recipient, "person_id" | "scope">, responsibleId: string | null) =>
  responsibleId === null || device.person_id === responsibleId || device.scope === "all";

/**
 * The devices an event goes to now, by its job's person, each device's scope and its person's
 * settings. Quiet hours hold an event back without queueing it: one still open when they end is
 * sent then, and one resolved meanwhile never is.
 */
export function routeEvent<R extends Recipient>(event: Pick<NotifyEvent, "kind" | "job">, devices: readonly R[], configOf: (personId: string) => NotificationConfig, now: Date) {
  const send: R[] = [];
  let held = 0;
  for (const device of devices) {
    if (!reaches(device, event.job.responsible_id) || device.failed_count >= MAX_FAILURES) continue;
    const config = configOf(device.person_id);
    if (!config.events[TOGGLE_OF[event.kind]]) continue;
    if (!URGENT[event.kind] && inQuietHours(config.quietHours, now)) held++;
    else send.push(device);
  }
  return { send, held };
}

/** How a delivery to one device went; a gone device no longer exists in its push service and is forgotten. */
export type Delivery = { ok: true } | { ok: false; gone: boolean; error: string };

/**
 * The port a notification channel implements: deliver one notice to devices, one outcome per
 * device in their order, never throwing for a single device. Web Push is the only channel
 * (lib/web-push.ts); the runner's pass is written against this, and the regressions fake it.
 */
export type Notifier = {
  name: string;
  deliver(notice: Notice, devices: readonly Pick<PushSubscriptionRow, "id" | "endpoint" | "keys">[]): Promise<Delivery[]>;
};
