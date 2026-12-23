/**
 * The runner's timer. Each time it fires it picks the wait until the next one, then ticks; `everyMs`
 * is that wait, which the heartbeat reports so the panel knows when to call the runner offline. It only
 * ever fires earlier than reported: when a tick found work, or `soon` says something arrived.
 */
export function tickTimer({
  idle,
  activeMs,
  idleMs,
  onError,
  schedule = (run, ms) => {
    const timer = setTimeout(run, ms);
    return () => clearTimeout(timer);
  },
  now = Date.now,
}: {
  idle: () => Promise<boolean>;
  activeMs: number;
  idleMs: number;
  onError: (error: unknown) => void;
  schedule?: (run: () => void, ms: number) => () => void;
  now?: () => number;
}) {
  let everyMs = activeMs;
  let dueAt = Infinity;
  let cancel = () => {};
  let onTick: () => Promise<unknown> = async () => {};

  function arm(ms: number) {
    cancel();
    dueAt = now() + ms;
    cancel = schedule(() => void fire(), ms);
  }

  /** An unreadable answer counts as work, so a database hiccup never slows the runner down. */
  const isIdle = async () =>
    idleMs > activeMs &&
    (await idle().catch((error: unknown) => {
      onError(error);
      return false;
    }));

  /** Brings a tick that an idle wait put far off back to the short one. */
  function soon() {
    if (dueAt - now() > activeMs) arm(activeMs);
  }

  async function fire() {
    // Armed before anything is awaited, so a read that never answers cannot stop the timer.
    arm(activeMs);
    everyMs = (await isIdle()) ? idleMs : activeMs;
    if (everyMs > activeMs) arm(everyMs);
    await onTick();
    if (everyMs > activeMs && !(await isIdle())) soon();
  }

  return {
    everyMs: () => everyMs,
    soon,
    start(tick: () => Promise<unknown>) {
      onTick = tick;
      arm(activeMs);
    },
  };
}
