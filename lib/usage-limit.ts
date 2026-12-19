import type { Stage } from "./events";

/**
 * A run that stopped on the harness's usage limit: the stage it was in, when the limit resets,
 * and the waiting event the watchdog moved it with. It applies only while that event is the job's
 * stage event, so a later stage makes it stale without clearing it.
 */
export type UsageLimitRecord = {
  /** ISO time the limit resets, as the notice gave it. */
  resetsAt: string;
  /** The stage the run was in when it hit the limit; the resume moves it back there. */
  stage: Stage;
  /** The stage event that moved the job to waiting for the limit. */
  eventId: string;
  /** The thread's notice, as it read. */
  notice: string;
  /** When the runner sent the thread on after the reset; set before the send, so a re-tick never sends twice. */
  resumedAt?: string;
};

/** The job's usage-limit wait while it is the reason the job waits; null once a later stage replaced it. */
export function activeUsageLimit(job: { stage: Stage; stage_event_id: string | null; usage_limit: UsageLimitRecord | null }): UsageLimitRecord | null {
  const limit = job.usage_limit;
  return job.stage === "waiting" && limit && limit.eventId === job.stage_event_id ? limit : null;
}

/** What a notice gives: the instant the limit resets, and the notice line itself. */
export type UsageLimitNotice = { resetsAt: Date; notice: string };

// Claude Code's notice, as threads show it: "You've hit your session limit · resets 7:40am (America/Argentina/Buenos_Aires)",
// sometimes followed by "(error type rate_limit, ...)"; older ones read "5-hour limit reached ∙ resets 3pm".
const NOTICE = /^((?:you['’]ve hit your\b[^\n]*?\blimit|[^\n]*?\blimit reached)\s*[·∙•-]\s*resets\b([^\n]*))/i;
/** A session limit resets within five hours of its notice; a weekly or spend limit names itself. */
const SESSION = /\b(?:session|5-hour)\s+limit\b|hit your limit\b/i;
/** Five hours, and an hour's margin for a notice that rounds its time. */
const SESSION_MS = 6 * 3_600_000;
const DATE = /^(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b\s*,?\s*(?:at\b)?\s*/i;
const TIME = /^(\d{1,2})(?::(\d{2}))?\s*([ap]\.?m\.?)?(?=$|[\s,;])/i;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
/** A notice whose time can't be read is retried after this long. */
const UNREAD_RETRY_MS = 60 * 60_000;

const validZone = (zone: string | undefined) => {
  if (!zone) return undefined;
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: zone }).resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
};

/** The wall clock in the zone at an instant, as the UTC milliseconds of that same wall clock. */
function wallMs(ms: number, timeZone: string) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" })
      .formatToParts(ms)
      .map((p) => [p.type, Number(p.value)]),
  );
  return Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour!, parts.minute!, parts.second!);
}

/** The instant the zone's clock reads this wall time; Date.UTC rolls an out-of-range day into the next month. */
function zonedInstant(year: number, month: number, day: number, hour: number, minute: number, timeZone: string) {
  const wall = Date.UTC(year, month, day, hour, minute);
  const guess = wall - (wallMs(wall, timeZone) - wall);
  // A second pass lands on the right side of a DST change between the wall time and the guess.
  return wall - (wallMs(guess, timeZone) - guess);
}

/** The reset the text names in the zone; null when it is not one of the forms Claude Code prints. */
function readReset(text: string, session: boolean, now: number, timeZone: string): number | null {
  let rest = text.trim();
  const date = DATE.exec(rest);
  if (date) rest = rest.slice(date[0].length);
  let hour = 0;
  let minute = 0;
  if (rest || !date) {
    const time = TIME.exec(rest);
    // A bare number is no time; it needs minutes or am/pm.
    if (!time || (time[2] === undefined && time[3] === undefined)) return null;
    hour = Number(time[1]);
    minute = Number(time[2] ?? 0);
    const half = time[3]?.[0]?.toLowerCase();
    if ((half ? hour < 1 || hour > 12 : hour > 23) || minute > 59) return null;
    if (half) hour = (hour % 12) + (half === "p" ? 12 : 0);
  }
  const today = new Date(wallMs(now, timeZone));
  if (date) {
    // The year that puts the date nearest to now, so a notice read across New Year keeps its date.
    const years = [-1, 0, 1].map((y) => zonedInstant(today.getUTCFullYear() + y, MONTHS.indexOf(date[1]!.slice(0, 3).toLowerCase()), Number(date[2]), hour, minute, timeZone));
    return years.reduce((a, b) => (Math.abs(b - now) < Math.abs(a - now) ? b : a));
  }
  const days = [-1, 0, 1, 2].map((d) => zonedInstant(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + d, hour, minute, timeZone));
  // A session notice read late (a sandbox ran on while the runner slept) names a reset already past:
  // the latest one within the session window from now. Any other limit resets at the next one.
  return session ? days.filter((t) => t <= now + SESSION_MS).at(-1)! : days.find((t) => t >= now)!;
}

/**
 * Reads the harness's usage-limit notice from a thread's last message, or null when the message is
 * not one. The reset is read in the zone the notice names, else `timeZone`, else the process's. A
 * notice whose time can't be read still counts, and is retried an hour later.
 */
export function parseUsageLimit(message: string | null, now: Date, timeZone?: string): UsageLimitNotice | null {
  const match = message && NOTICE.exec(message.trim());
  if (!match) return null;
  const [time = "", ...notes] = match[2]!.split("(");
  const named = notes.map((note) => validZone(note.slice(0, note.indexOf(")")).trim())).find(Boolean);
  const zone = named ?? validZone(timeZone) ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const resetsAt = readReset(time, SESSION.test(match[1]!), now.getTime(), zone) ?? now.getTime() + UNREAD_RETRY_MS;
  return { resetsAt: new Date(resetsAt), notice: match[1]!.trim() };
}

/** The waiting event's summary: the reset in the runner's zone, with the day when it is not today. */
export function usageWaitSummary(resetsAt: Date, now: Date, timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone) {
  const day = (d: Date) => new Intl.DateTimeFormat("en-GB", { timeZone, dateStyle: "short" }).format(d);
  const clock = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23", ...(day(resetsAt) !== day(now) && { day: "numeric", month: "short" }) }).format(resetsAt);
  return `Hit the usage limit; resumes after ${clock} (${timeZone}).`;
}

/**
 * The notice the job already waited out and resumed from. A resumed thread that stops again
 * without a new message still ends on it, and it must not read as a new wait.
 */
export const resumedNotice = (job: { usage_limit: UsageLimitRecord | null }) => (job.usage_limit?.resumedAt ? job.usage_limit.notice : null);

/** The thread's usage-limit notice, unless it is the one the job already resumed from. */
export function freshUsageLimit(message: string | null, now: Date, resumed: string | null) {
  const limit = parseUsageLimit(message, now);
  return limit && limit.notice !== resumed ? limit : null;
}

/**
 * Until when the plan's usage limit holds, read from the jobs waiting on it: the latest reset still
 * ahead of now, or null when no job waits on a limit in force.
 */
export function usageLimitUntil(jobs: readonly Parameters<typeof activeUsageLimit>[0][], now: Date): Date | null {
  const resets = jobs.flatMap((job) => {
    const limit = activeUsageLimit(job);
    const at = limit ? Date.parse(limit.resetsAt) : NaN;
    return at > now.getTime() ? [at] : [];
  });
  return resets.length ? new Date(Math.max(...resets)) : null;
}
