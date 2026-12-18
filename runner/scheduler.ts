import { everyAtMost } from "./queue";
import { isolated } from "./reconcile";

/** The queue's `serial`: runs `step` as one queue step, settling with its result or `undefined` when it failed. */
type Enqueue = (name: string, step: () => Promise<boolean>, fields: () => Record<string, unknown>) => Promise<boolean | undefined>;

// The timer's tick as declared steps. Each step names the steps it must run after, with the reason
// next to the edge; the order is resolved once at startup and never changes while the runner runs.

export type Step<C> = {
  name: string;
  /** Steps this one must run after. Declaration order breaks every tie, so a mod's step without edges runs last. */
  after?: readonly string[];
  /** Runs at most once per this many ms, the first time this long after startup; a run that is not due leaves no result. */
  every?: number;
  /** Asked on every tick; a step that is off leaves no result. */
  enabled?: () => boolean;
  run: (ctx: C) => Promise<unknown>;
};

/**
 * Orders steps so each runs after every step it names, keeping declaration order wherever the edges
 * allow it. Throws on a duplicate name, a name no step has, or a cycle.
 */
export function orderSteps<S extends Pick<Step<never>, "name" | "after">>(steps: readonly S[]): S[] {
  const names = new Set<string>();
  for (const step of steps) {
    if (names.has(step.name)) throw new Error(`two steps are named ${step.name}`);
    names.add(step.name);
  }
  for (const step of steps) {
    for (const name of step.after ?? []) if (!names.has(name)) throw new Error(`step ${step.name} runs after ${name}, and no step has that name`);
  }
  const done = new Set<string>();
  const order: S[] = [];
  while (order.length < steps.length) {
    const next = steps.find((step) => !done.has(step.name) && (step.after ?? []).every((name) => done.has(name)));
    if (!next) {
      const waiting = steps.filter((step) => !done.has(step.name)).map((step) => step.name);
      throw new Error(`steps ${waiting.join(", ")} wait on each other in a cycle`);
    }
    done.add(next.name);
    order.push(next);
  }
  return order;
}

/**
 * Runs the steps in their resolved order, each on its own: one failing (a source or GitHub down)
 * returns its error as its result and never skips the steps after it. `stepsMs` has one key per
 * step that ran and `results` one per step that ran and returned something, for the log.
 */
export function stepScheduler<C>(steps: readonly Step<C>[], ctx: C, now = Date.now) {
  const order = orderSteps(steps);
  // Each run is `undefined` when the step was not due, so a step that ran and returned nothing still gets its time.
  const runs = new Map<string, () => Promise<{ result: unknown } | undefined>>(
    order.map((step) => {
      if (step.every === undefined) return [step.name, async () => ({ result: await isolated(() => step.run(ctx)) })];
      const due = everyAtMost(step.every, async () => ({ result: await step.run(ctx) }), now);
      return [step.name, async () => {
        const ran = await due();
        return ran && ("result" in ran ? ran : { result: ran });
      }];
    }),
  );
  const checkSkip = (skip: readonly string[]) => {
    for (const name of skip) if (!runs.has(name)) throw new Error(`no step ${name} to skip`);
  };
  /** Runs one step unless it is skipped or off, adding its time and result to the tick's. */
  async function runStep(step: Step<C>, skip: readonly string[], results: Record<string, unknown>, stepsMs: Record<string, number>) {
    if (skip.includes(step.name) || step.enabled?.() === false) return;
    const started = now();
    const ran = await runs.get(step.name)!();
    // A step that is not due is left out, so its zero never drags the averages down.
    if (!ran) return;
    stepsMs[step.name] = now() - started;
    if (ran.result !== undefined) results[step.name] = ran.result;
  }
  return {
    order: order.map((step) => step.name),
    /** Runs the steps one after another in the caller's turn, as the startup reconcile does inside its own queue step. */
    async run({ skip = [] }: { skip?: readonly string[] } = {}) {
      checkSkip(skip);
      const results: Record<string, unknown> = {};
      const stepsMs: Record<string, number> = {};
      for (const step of order) await runStep(step, skip, results, stepsMs);
      return { results, stepsMs };
    },
    /**
     * Queues each step as its own background queue step, all at once and in order, so interactive
     * work can run between two steps while the order still holds. Settles when the last has run;
     * `ms` is from the first step's start to the last one's end and `waitMs` the first step's wait.
     */
    async queued(serial: Enqueue, { skip = [] }: { skip?: readonly string[] } = {}) {
      checkSkip(skip);
      const results: Record<string, unknown> = {};
      const stepsMs: Record<string, number> = {};
      const enqueued = now();
      let started: number | undefined;
      await Promise.all(
        order.filter((step) => !skip.includes(step.name)).map(async (step) => {
          const ran = await serial(`tick:${step.name}`, async () => {
            started ??= now();
            await runStep(step, skip, results, stepsMs);
            return true;
          }, () => ({}));
          // The queue logged the timeout; the tick's result says which step it was.
          if (!ran) results[step.name] = { error: "step timed out on the queue" };
        }),
      );
      const end = now();
      return { results, stepsMs, ms: end - (started ?? end), waitMs: (started ?? end) - enqueued };
    },
  };
}
