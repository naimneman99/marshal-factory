import assert from "node:assert/strict";
import { feedRecovery, feedStatus, needsSignIn, SignInRequired, worstFeed } from "../components/panel/feed-recovery";

// A feed in error reaches the footer as an error, not folded into "connecting".
assert.equal(feedStatus("error"), "error");
assert.equal(feedStatus("live"), "live");
assert.equal(feedStatus("stale"), "connecting");

// The footer shows the worst of every feed, so a dead jobs feed is not hidden by a live runs feed.
assert.deepEqual(
  worstFeed([{ status: "live" }, { status: "error", error: "Live query refresh failed" }, { status: "connecting" }]),
  { status: "error", error: "Live query refresh failed" },
);
assert.deepEqual(worstFeed([{ status: "live" }, { status: "connecting" }]), { status: "connecting", error: undefined });
assert.deepEqual(worstFeed([{ status: "live" }, { status: "live" }]), { status: "live", error: undefined });

// A renewal the session no longer covers goes to sign-in instead of failing for good.
assert.equal(needsSignIn({ status: 401, redirected: false, url: "http://x/api/live/jobs" }), true);
assert.equal(needsSignIn({ status: 200, redirected: true, url: "http://x/auth/sign-in" }), true);
assert.equal(needsSignIn({ status: 500, redirected: false, url: "http://x/api/live/jobs" }), false);

function harness() {
  const timers: { run: () => void; ms: number; cancelled: boolean }[] = [];
  let now = 0;
  let down = false;
  let rebuilds = 0;
  let refreshes = 0;
  let outcome: () => Promise<void> = () => Promise.resolve();
  const signals: AbortSignal[] = [];
  const recovery = feedRecovery(
    {
      rebuild: (signal) => {
        rebuilds += 1;
        signals.push(signal);
        return outcome();
      },
      refresh: () => void (refreshes += 1),
      isDown: () => down,
      schedule: (run, ms) => {
        const timer = { run, ms, cancelled: false };
        timers.push(timer);
        return () => void (timer.cancelled = true);
      },
      now: () => now,
    },
    { baseMs: 1_000, capMs: 8_000, hiddenMs: 300_000 },
  );
  const pending = () => timers.filter((t) => !t.cancelled);
  const fire = async () => {
    const timer = pending().at(-1)!;
    timer.cancelled = true;
    timer.run();
    await new Promise((r) => setTimeout(r, 0));
  };
  return {
    recovery,
    pending,
    fire,
    signals,
    get rebuilds() { return rebuilds; },
    get refreshes() { return refreshes; },
    setDown: (v: boolean) => void (down = v),
    setNow: (v: number) => void (now = v),
    setOutcome: (f: () => Promise<void>) => void (outcome = f),
  };
}

{
  // A feed in error rebuilds the client with backoff, once however many feeds report it.
  const h = harness();
  h.setDown(true);
  h.recovery.failed();
  h.recovery.failed();
  assert.equal(h.pending().length, 1);
  assert.equal(h.pending()[0].ms, 1_000);
  h.setOutcome(() => Promise.reject(new Error("offline")));
  await h.fire();
  assert.equal(h.rebuilds, 1);
  // A failed rebuild tries again, later.
  assert.equal(h.pending().length, 1);
  assert.equal(h.pending()[0].ms, 2_000);
  h.setOutcome(() => Promise.resolve());
  await h.fire();
  assert.equal(h.rebuilds, 2);
  assert.equal(h.pending().length, 0);
  // Once every feed is live, the backoff starts over.
  h.recovery.live();
  h.recovery.failed();
  assert.equal(h.pending()[0].ms, 1_000);
}

{
  // Coming back online rebuilds at once instead of waiting out the backoff.
  const h = harness();
  h.setDown(true);
  h.recovery.failed();
  h.recovery.online();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(h.rebuilds, 1);
  assert.equal(h.pending().length, 0);
  // Online with every feed live changes nothing.
  h.setDown(false);
  h.recovery.online();
  assert.equal(h.rebuilds, 1);
}

{
  // A tab hidden for more than 5 minutes refreshes the server data once and rebuilds failed feeds.
  const h = harness();
  h.recovery.hidden();
  h.setNow(60_000);
  h.recovery.visible();
  assert.equal(h.refreshes, 0);
  assert.equal(h.rebuilds, 0);
  h.recovery.hidden();
  h.setNow(60_000 + 300_001);
  h.setDown(true);
  h.recovery.visible();
  h.recovery.visible();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(h.refreshes, 1);
  assert.equal(h.rebuilds, 1);
}

{
  // A rebuild that needs sign-in stops: no retry loop while the page goes to /auth/sign-in.
  const h = harness();
  h.setDown(true);
  h.setOutcome(() => Promise.reject(new SignInRequired()));
  h.recovery.failed();
  await h.fire();
  assert.equal(h.pending().length, 0);
  h.recovery.failed();
  h.recovery.online();
  assert.equal(h.pending().length, 0);
  assert.equal(h.rebuilds, 1);
}

{
  // Unmounting cancels a pending backoff; a strict-mode remount resumes recovery.
  const h = harness();
  h.setDown(true);
  h.recovery.failed();
  assert.equal(h.pending().length, 1);
  h.recovery.stop();
  assert.equal(h.pending().length, 0);
  h.recovery.failed();
  h.recovery.online();
  assert.equal(h.pending().length, 0);
  assert.equal(h.rebuilds, 0);
  h.recovery.start();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(h.rebuilds, 1);
}

{
  // Unmounting mid-rebuild aborts it, and its failure schedules no retry.
  const h = harness();
  h.setDown(true);
  let reject!: (e: Error) => void;
  h.setOutcome(() => new Promise((_, r) => (reject = r)));
  h.recovery.online();
  assert.equal(h.signals[0].aborted, false);
  h.recovery.stop();
  assert.equal(h.signals[0].aborted, true);
  reject(new Error("offline"));
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(h.pending().length, 0);
}

console.log("feed-recovery regressions passed");
