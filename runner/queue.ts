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

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

type Cause = { message: string; code?: string | number };
const codeOf = (error: unknown) => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" || typeof code === "number" ? { code } : {};
};
const causeOf = (error: unknown) => (error as { cause?: unknown } | null)?.cause;
const CAUSE_DEPTH = 5;

/**
 * An error as a log line's fields. Drizzle's "Failed query: ..." names only the query; why it failed
 * (pg's reason and code) is in `cause`, so the chain is kept, cut off at a depth a loop cannot pass.
 */
export function errorDetail(error: unknown): { error: string; code?: string | number; cause?: Cause[] } {
  const cause: Cause[] = [];
  for (let next = causeOf(error); next !== undefined && cause.length < CAUSE_DEPTH; next = causeOf(next)) {
    cause.push({ message: message(next), ...codeOf(next) });
  }
  return { error: message(error), ...codeOf(error), ...(cause.length > 0 && { cause }) };
}

/**
 * The runner's serial queue: one step at a time, so intents, the timer and the reconcile never
 * touch the same issue at once. Every step runs with a hard timeout and caught errors, so no single
 * promise can stall the queue; a step that times out is logged and the queue moves on.
 */
export function serialQueue(log: (event: string, detail: Record<string, unknown>) => void, timeoutMs = 300_000) {
  let chain: Promise<unknown> = Promise.resolve();

  /** `fields` turns the step's result into its line's fields; by default the line has it as `result`. */
  function serial<T>(name: string, step: () => Promise<T>, fields: (result: T) => Record<string, unknown> = (result) => ({ result })): Promise<T | undefined> {
    const enqueued = Date.now();
    const next = chain.then(async () => {
      const started = Date.now();
      const waitMs = started - enqueued;
      try {
        const result = await withTimeout(step, timeoutMs, (error) => log(`${name}:late-error`, errorDetail(error)));
        log(name, { ms: Date.now() - started, waitMs, ...fields(result) });
        return result;
      } catch (error) {
        log(`${name}:error`, { ms: Date.now() - started, waitMs, ...errorDetail(error) });
        return undefined;
      }
    });
    chain = next;
    return next;
  }

  return { serial, idle: () => chain };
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
