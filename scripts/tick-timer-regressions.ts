import assert from "node:assert/strict";
import { tickTimer } from "../lib/tick-timer";

// The runner's timer: short ticks while there is work, long ones while there is none, and never a
// wait longer than the one it reports. Needs no database: the clock and the idle check are fakes.

const settle = () => new Promise((resolve) => setImmediate(resolve));

function harness({ activeMs = 90, idleMs = 900 } = {}) {
  let clock = 0;
  let timers: { at: number; run: () => void }[] = [];
  const state = { idle: async () => false, onTick: async () => {} };
  const ticks: { at: number; everyMs: number }[] = [];
  const errors: unknown[] = [];
  const timer = tickTimer({
    idle: () => state.idle(),
    activeMs,
    idleMs,
    onError: (error) => void errors.push(error),
    now: () => clock,
    schedule: (run, ms) => {
      const entry = { at: clock + ms, run };
      timers.push(entry);
      return () => void (timers = timers.filter((t) => t !== entry));
    },
  });
  async function advance(to: number) {
    for (;;) {
      await settle();
      const next = timers.toSorted((a, b) => a.at - b.at)[0];
      if (!next || next.at > to) break;
      clock = next.at;
      timers = timers.filter((t) => t !== next);
      next.run();
    }
    clock = to;
    await settle();
  }
  timer.start(async () => {
    ticks.push({ at: clock, everyMs: timer.everyMs() });
    await state.onTick();
  });
  return { timer, state, ticks, errors, advance, at: () => ticks.map((t) => t.at) };
}

{
  const h = harness();
  await h.advance(270);
  assert.deepEqual(h.at(), [90, 180, 270], "work to watch: every short tick");
  h.state.idle = async () => true;
  await h.advance(2_200);
  assert.deepEqual(h.at(), [90, 180, 270, 360, 1_260, 2_160], "nothing to watch: the next tick finds out, then the long wait");
  assert.deepEqual(h.ticks.map((t) => t.everyMs), [90, 90, 90, 900, 900, 900], "each tick reports the wait that follows it");
}

{
  const h = harness();
  h.state.idle = async () => true;
  await h.advance(300);
  h.state.idle = async () => false;
  h.timer.soon();
  await h.advance(480);
  assert.deepEqual(h.at(), [90, 390, 480], "an arrival brings back the short tick");
  h.timer.soon();
  await h.advance(570);
  assert.deepEqual(h.at(), [90, 390, 480, 570], "and never puts off one already near");
}

{
  const h = harness();
  h.state.idle = async () => true;
  h.state.onTick = async () => void (h.state.idle = async () => false);
  await h.advance(180);
  assert.deepEqual(h.at(), [90, 180], "a tick that found work is followed by a short one");
}

{
  const h = harness();
  h.state.idle = async () => Promise.reject(new Error("connection reset"));
  await h.advance(180);
  assert.deepEqual(h.at(), [90, 180], "an unreadable answer counts as work");
  assert.equal(h.errors.length, 2, "and is reported");
  h.state.idle = () => new Promise(() => {});
  await h.advance(270);
  h.state.idle = async () => false;
  await h.advance(360);
  assert.deepEqual(h.at(), [90, 180, 360], "a read that never answers does not stop the timer");
}

{
  const h = harness({ idleMs: 90 });
  h.state.idle = async () => assert.fail("not asked");
  await h.advance(180);
  assert.deepEqual([h.at(), h.errors.length], [[90, 180], 0], "with idleTickSeconds at tickSeconds it never slows down or asks");
}

console.log("tick timer regressions passed");
