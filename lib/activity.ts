/** The most lines `machines.activity` keeps; the oldest goes first. */
export const ACTIVITY_LINES = 30;

/** One finished queue step. `event` is the step's name, which code builds (`tick:launch`, `intent:stop`), never issue text. */
export type ActivityLine = { at: string; event: string; ms: number; summary: ActivitySummary };

/** Only outcome words: a step's result and error can carry issue text or secrets, so neither reaches a line. */
export type ActivitySummary = "ok" | "error";

/** What a runner is doing, as `machines.activity` holds it for the panel. */
export type Activity = {
  state: "idle" | "busy";
  /** The step running, or null when idle. */
  step: string | null;
  /** When the runner entered this state. */
  since: string;
  /** Steps queued behind the one running. */
  waiting: number;
  lines: ActivityLine[];
};

export type StepOutcome = { ok: true; value: unknown } | { ok: false; error: unknown };

export const idleActivity = (at: Date): Activity => ({ state: "idle", step: null, since: at.toISOString(), waiting: 0, lines: [] });

export const stepStarted = (activity: Activity, step: string, waiting: number, at: Date): Activity => ({
  ...activity,
  state: "busy",
  step,
  since: at.toISOString(),
  waiting,
});

export function stepEnded(activity: Activity, step: string, ms: number, outcome: StepOutcome, waiting: number, at: Date): Activity {
  const line: ActivityLine = { at: at.toISOString(), event: step, ms, summary: outcome.ok ? "ok" : "error" };
  return { state: "idle", step: null, since: at.toISOString(), waiting, lines: [...activity.lines, line].slice(-ACTIVITY_LINES) };
}

type Timers = { now: () => number; schedule: (run: () => void, ms: number) => void };

/**
 * Publishes the queue's activity beside the serial queue, never through it, which would make the
 * queue wait on itself. Changes coalesce: one write at a time, at most one per `minIntervalMs`, and
 * a change made while a write is in flight goes out in a trailing write once it lands. With a write
 * shorter than half of `minIntervalMs`, every change is written within 1.5 × `minIntervalMs`.
 */
export function activityWriter({
  write,
  onError,
  minIntervalMs = 1_000,
  now = Date.now,
  schedule = (run, ms) => void setTimeout(run, ms),
}: {
  write: (activity: Activity) => Promise<void>;
  onError: (error: unknown) => void;
  minIntervalMs?: number;
} & Partial<Timers>) {
  let activity = idleActivity(new Date(now()));
  let dirty = false;
  let inFlight = false;
  let scheduled = false;
  let lastWriteAt = -Infinity;

  function flush() {
    scheduled = false;
    if (inFlight || !dirty) return;
    dirty = false;
    inFlight = true;
    lastWriteAt = now();
    void write(activity)
      .catch(onError)
      .finally(() => {
        inFlight = false;
        kick();
      });
  }

  function kick() {
    if (!dirty || inFlight || scheduled) return;
    scheduled = true;
    schedule(flush, Math.max(0, lastWriteAt + minIntervalMs - now()));
  }

  function update(next: Activity) {
    activity = next;
    dirty = true;
    kick();
  }

  return {
    current: () => activity,
    hooks: {
      onStart: (step: string, waiting: number) => update(stepStarted(activity, step, waiting, new Date(now()))),
      onEnd: (step: string, ms: number, outcome: StepOutcome, waiting: number) =>
        update(stepEnded(activity, step, ms, outcome, waiting, new Date(now()))),
    },
  };
}

export type QueueHooks = ReturnType<typeof activityWriter>["hooks"];
