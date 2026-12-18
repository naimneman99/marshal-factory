import type { LiveQueryState } from "@neon/realtime/client";

export type FeedStatus = "live" | "connecting" | "error";
export type FeedHealth = { status: FeedStatus; error?: string };

export const SIGN_IN = "/auth/sign-in";

/** A seal renewal the session no longer covers: the page is leaving for sign-in, so nothing retries. */
export class SignInRequired extends Error {
  constructor() {
    super("The session expired; signing in again");
  }
}

export function feedStatus(status: LiveQueryState["status"]): FeedStatus {
  if (status === "live") return "live";
  return status === "error" ? "error" : "connecting";
}

const RANK: Record<FeedStatus, number> = { live: 0, connecting: 1, error: 2 };

/** The footer's status: the worst of every feed on the page. */
export function worstFeed(feeds: readonly FeedHealth[]): FeedHealth {
  const worst = feeds.reduce<FeedHealth>((a, b) => (RANK[b.status] > RANK[a.status] ? b : a), { status: "live" });
  return { status: worst.status, error: worst.error };
}

/** The API answers 401 without a session; a page route redirects to sign-in instead. */
export function needsSignIn(res: { status: number; redirected: boolean; url: string }) {
  return res.status === 401 || (res.redirected && new URL(res.url).pathname === SIGN_IN);
}

export type FeedRecoveryDeps = {
  /** Reseals every feed and swaps in a new client unless `signal` aborts first; rejects when it could not. */
  rebuild: (signal: AbortSignal) => Promise<void>;
  /** Re-reads the server-rendered data. */
  refresh: () => void;
  /** Whether any feed is not live. */
  isDown: () => boolean;
  schedule: (run: () => void, ms: number) => () => void;
  now: () => number;
};

/**
 * When to rebuild the realtime client. An error is final for a subscription and a failed seal
 * renewal is final for the feed, so the only way back is a new client with fresh seals: after a
 * feed fails, with backoff, and at once when the network or the tab comes back. A rebuild that
 * needs sign-in ends it, since the page is leaving. `stop` pauses it until `start`, so an unmount
 * leaves no timer or rebuild behind and a strict-mode remount resumes it.
 */
export function feedRecovery(deps: FeedRecoveryDeps, { baseMs = 1_000, capMs = 30_000, hiddenMs = 5 * 60_000 } = {}) {
  let failures = 0;
  let cancel: (() => void) | undefined;
  let inflight: AbortController | undefined;
  let signedOut = false;
  let active = true;
  let hiddenAt: number | undefined;

  const run = async () => {
    cancel = undefined;
    const controller = new AbortController();
    inflight = controller;
    try {
      await deps.rebuild(controller.signal);
    } catch (error) {
      if (error instanceof SignInRequired) signedOut = true;
      if (inflight !== controller) return;
      inflight = undefined;
      later();
      return;
    }
    if (inflight === controller) inflight = undefined;
  };

  function later() {
    if (signedOut || !active || inflight || cancel) return;
    const delayMs = Math.min(baseMs * 2 ** failures, capMs);
    failures += 1;
    cancel = deps.schedule(() => void run(), delayMs);
  }

  const now = () => {
    if (signedOut || !active || inflight || !deps.isDown()) return;
    cancel?.();
    void run();
  };

  return {
    failed: later,
    live() {
      failures = 0;
    },
    online: now,
    hidden() {
      hiddenAt = deps.now();
    },
    visible() {
      const away = hiddenAt === undefined ? 0 : deps.now() - hiddenAt;
      hiddenAt = undefined;
      if (away > hiddenMs) deps.refresh();
      now();
    },
    start() {
      active = true;
      now();
    },
    stop() {
      active = false;
      cancel?.();
      cancel = undefined;
      inflight?.abort();
      inflight = undefined;
    },
  };
}
