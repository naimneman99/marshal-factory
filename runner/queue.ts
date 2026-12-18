import type { QueueHooks } from "../lib/activity";
import { errorDetail } from "../lib/error-detail";

/**
 * Races `step` against a hard timeout. A step that loses keeps running; its later rejection goes to
 * `onLateError` instead of being left unhandled.
 */
export async function withTimeout<T>(step: () => Promise<T>, timeoutMs: number, onLateError: (error: unknown) => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abandoned = false;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      abandoned = true;
      reject(new Error(`step timed out after ${timeoutMs} ms`));
    }, timeoutMs);
  });
  const running = Promise.resolve().then(step);
  running.catch((error: unknown) => {
    if (abandoned) onLateError(error);
  });
  try {
    return await Promise.race([running, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The runner's serial queue: one step at a time, so intents, the timer and the reconcile never
 * touch the same issue at once. Every step runs with a hard timeout and caught errors, so no single
 * promise can stall the queue; a step that times out is logged and the queue moves on.
 *
 * Interactive steps (an owner's intent, a write-back or stop the panel waits on) go ahead of every
 * background step still pending, so they wait for the step in flight and nothing more. Each
 * priority stays first in, first out.
 *
 * `hooks` hear each step start and end with the count still waiting; they must not block, since
 * the queue calls them in line.
 */
export function serialQueue(log: (event: string, detail: Record<string, unknown>) => void, timeoutMs = 300_000, hooks?: QueueHooks) {
  const pending = { interactive: [] as (() => Promise<void>)[], background: [] as (() => Promise<void>)[] };
  let running = false;
  let drained = Promise.withResolvers<void>();
  drained.resolve();

  function pump() {
    if (running) return;
    const next = pending.interactive.shift() ?? pending.background.shift();
    if (!next) {
      drained.resolve();
      return;
    }
    running = true;
    void next().finally(() => {
      running = false;
      pump();
    });
  }

  function enqueue<T>(priority: keyof typeof pending, name: string, step: () => Promise<T>, fields: (result: T) => Record<string, unknown>) {
    const enqueued = Date.now();
    const { promise, resolve } = Promise.withResolvers<T | undefined>();
    const waiting = () => pending.interactive.length + pending.background.length;
    if (!running && pending.interactive.length + pending.background.length === 0) drained = Promise.withResolvers<void>();
    pending[priority].push(async () => {
      const started = Date.now();
      const waitMs = started - enqueued;
      hooks?.onStart(name, waiting());
      try {
        const result = await withTimeout(step, timeoutMs, (error) => log(`${name}:late-error`, errorDetail(error)));
        const ms = Date.now() - started;
        log(name, { ms, waitMs, ...fields(result) });
        hooks?.onEnd(name, ms, { ok: true, value: result }, waiting());
        resolve(result);
      } catch (error) {
        const ms = Date.now() - started;
        log(`${name}:error`, { ms, waitMs, ...errorDetail(error) });
        hooks?.onEnd(name, ms, { ok: false, error }, waiting());
        resolve(undefined);
      }
    });
    pump();
    return promise;
  }

  /** `fields` turns the step's result into its line's fields; by default the line has it as `result`. */
  const serial = <T>(name: string, step: () => Promise<T>, fields: (result: T) => Record<string, unknown> = (result) => ({ result })) =>
    enqueue("background", name, step, fields);
  /** Like `serial`, ahead of every background step still pending. */
  const interactive = <T>(name: string, step: () => Promise<T>, fields: (result: T) => Record<string, unknown> = (result) => ({ result })) =>
    enqueue("interactive", name, step, fields);

  /** Settles once nothing is running or pending, including steps queued after the call. */
  return { serial, interactive, idle: () => drained.promise };
}

/**
 * Runs `step` at most once per `everyMs`. The clock only advances when a run succeeds, so a failed
 * run is retried at the next chance, and a run still going (perhaps abandoned by a queue timeout)
 * is never started a second time.
 */
export function everyAtMost<T>(everyMs: number, step: () => Promise<T>, now = Date.now) {
  let last = now();
  let running = false;
  return async (): Promise<T | { error: string } | undefined> => {
    if (running || now() - last < everyMs) return undefined;
    running = true;
    try {
      const result = await step();
      last = now();
      return result;
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    } finally {
      running = false;
    }
  };
}
