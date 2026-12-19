import type { Stage } from "./events";

// The digest: the facts a project manager would check, gathered without an LLM. Every open issue
// in the team is set beside its job and PR, and each flag in FLAGS is one kind of drift between
// them. Pure: the runner (runner/digest.ts) reads Linear and the jobs table and passes them in.

export type DigestIssue = {
  /** Linear's id, the job's external_id. */
  id: string;
  key: string;
  title: string;
  url: string;
  /** The type is Linear's: triage, backlog, unstarted, started, completed or canceled. */
  state: { name: string; type: string };
  labels: string[];
  createdAt: string;
  updatedAt: string;
  project: string | null;
  repo: string | null;
  version: string | null;
  milestone: string | null;
};

export type DigestJob = {
  externalId: string;
  key: string;
  title: string;
  stage: Stage;
  stageAt: string | null;
  /** A waiting job whose wait is the harness's usage limit, which ends by itself, is not waiting on the owner. */
  usageLimited: boolean;
};

/** A job's PR: open while the job sits in pr, merged once it is merged. */
export type DigestPr = { externalId: string; url: string; state: "open" | "merged" };

export type DigestFlag = { flag: FlagName; detail: string };

export type DigestIssueFacts = {
  key: string;
  title: string;
  url: string;
  state: string;
  project: string | null;
  repo: string | null;
  version: string | null;
  milestone: string | null;
  updatedAt: string;
  job: { stage: Stage; stageAt: string | null } | null;
  pr: { url: string; state: DigestPr["state"] } | null;
  flags: DigestFlag[];
};

export type DigestFacts = {
  at: string;
  issues: DigestIssueFacts[];
  counts: Record<FlagName, number>;
};

export type DigestOptions = { label: string };

const DAY_MS = 86_400_000;
const CLOSED = new Set(["completed", "canceled"]);
const isClosed = (issue: DigestIssue) => CLOSED.has(issue.state.type);
const daysSince = (iso: string, now: Date) => (now.getTime() - new Date(iso).getTime()) / DAY_MS;

type FlagContext = {
  issue: DigestIssue;
  job: DigestJob | null;
  pr: DigestPr | null;
  /** Other issues' merged jobs, for the superseded check. */
  merged: readonly DigestJob[];
  now: Date;
  options: DigestOptions;
};

/** Each flag returns why it holds, or null. */
type Flag = (c: FlagContext) => string | null;

const WAITING_DAYS = 3;
const BACKLOG_DAYS = 14;

export const FLAGS = {
  waitingOnOwner: ({ job, now }) => {
    if (job?.stage !== "waiting" || job.usageLimited || !job.stageAt) return null;
    const days = daysSince(job.stageAt, now);
    return days > WAITING_DAYS ? `waiting on the owner for ${Math.floor(days)} days` : null;
  },
  inProgressWithoutJob: ({ issue, job }) =>
    issue.state.type === "started" && (!job || job.stage === "failed") ? `${issue.state.name} with ${job ? "only a failed job" : "no job"}` : null,
  factoryLabelOnOwnerTask: ({ issue, options }) =>
    /^\s*\[owner\]/i.test(issue.title) && issue.labels.some((l) => l.toLowerCase() === options.label.toLowerCase()) ? `the ${options.label} label on an [owner] task` : null,
  staleBacklog: ({ issue, now }) => {
    if (issue.state.type !== "backlog") return null;
    const days = daysSince(issue.updatedAt, now);
    return days > BACKLOG_DAYS ? `untouched in ${issue.state.name} for ${Math.floor(days)} days` : null;
  },
  closedWithOpenPr: ({ issue, pr }) => (isClosed(issue) && pr?.state === "open" ? `${issue.state.name} in Linear with ${pr.url} still open` : null),
  mergedWithOpenIssue: ({ issue, pr }) => (!isClosed(issue) && pr?.state === "merged" ? `${pr.url} merged with the issue still ${issue.state.name}` : null),
  maybeSuperseded: ({ issue, pr, merged }) => {
    if (isClosed(issue) || pr?.state === "merged") return null;
    const later = merged.filter((m) => m.stageAt && m.stageAt > issue.createdAt && titlesOverlap(issue.title, m.title));
    return later.length ? `title overlaps merged ${later.map((m) => m.key).join(", ")}` : null;
  },
} satisfies Record<string, Flag>;
export type FlagName = keyof typeof FLAGS;
export const FLAG_NAMES = Object.keys(FLAGS) as FlagName[];

const STOPWORDS = new Set(["the", "and", "for", "with", "from", "into", "onto", "its", "his", "her", "their", "our", "a", "an", "of", "to", "in", "on", "at", "by", "is", "be", "as", "or", "it", "that", "this", "when", "not", "no"]);
// A leading tag such as [owner] or [marshal-factory] names who or where, not the work.
const words = (title: string) => new Set(title.replace(/^\s*\[[^\]]*\]/, "").toLowerCase().match(/[a-z0-9]+/g)?.filter((w) => w.length > 2 && !STOPWORDS.has(w)) ?? []);

/** At least two shared words, covering most of the shorter title. */
export function titlesOverlap(a: string, b: string) {
  const [x, y] = [words(a), words(b)];
  const shared = [...x].filter((w) => y.has(w)).length;
  return shared >= 2 && shared / Math.min(x.size, y.size) >= 0.6;
}

export function digestFacts(issues: readonly DigestIssue[], jobs: readonly DigestJob[], prs: readonly DigestPr[], now: Date, options: DigestOptions = { label: "factory" }): DigestFacts {
  const jobOf = new Map(jobs.map((j) => [j.externalId, j]));
  const prOf = new Map(prs.map((p) => [p.externalId, p]));
  const merged = jobs.filter((j) => j.stage === "merged");
  const counts = Object.fromEntries(FLAG_NAMES.map((f) => [f, 0])) as Record<FlagName, number>;
  const rows = issues.map((issue): DigestIssueFacts => {
    const job = jobOf.get(issue.id) ?? null;
    const pr = prOf.get(issue.id) ?? null;
    const context = { issue, job, pr, merged: merged.filter((m) => m.externalId !== issue.id), now, options };
    const flags = FLAG_NAMES.flatMap((flag) => {
      const detail = FLAGS[flag](context);
      return detail === null ? [] : [{ flag, detail }];
    });
    for (const { flag } of flags) counts[flag]++;
    return {
      key: issue.key,
      title: issue.title,
      url: issue.url,
      state: issue.state.name,
      project: issue.project,
      repo: issue.repo,
      version: issue.version,
      milestone: issue.milestone,
      updatedAt: issue.updatedAt,
      job: job && { stage: job.stage, stageAt: job.stageAt },
      pr: pr && { url: pr.url, state: pr.state },
      flags,
    };
  });
  return { at: now.toISOString(), issues: rows, counts };
}

/**
 * The configured local hour slot a digest is owed for, or null when the latest digest already
 * covers the most recent one. A slot missed while the runner was down is owed at the next tick.
 */
export function digestDue(hours: readonly number[], now: Date, latest: Date | null): Date | null {
  const slots = [-1, 0].flatMap((dayOffset) =>
    hours.map((hour) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + dayOffset, hour)),
  );
  const slot = slots.filter((s) => s <= now).sort((a, b) => b.getTime() - a.getTime())[0];
  if (!slot) return null;
  return latest && latest >= slot ? null : slot;
}
