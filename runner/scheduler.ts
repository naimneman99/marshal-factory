import { everyAtMost } from "./queue";
import { isolated } from "./reconcile";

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
  return {
    order: order.map((step) => step.name),
    async run({ skip = [] }: { skip?: readonly string[] } = {}) {
      for (const name of skip) if (!runs.has(name)) throw new Error(`no step ${name} to skip`);
      const results: Record<string, unknown> = {};
      const stepsMs: Record<string, number> = {};
      for (const step of order) {
        if (skip.includes(step.name) || step.enabled?.() === false) continue;
        const started = now();
        const ran = await runs.get(step.name)!();
        // A step that is not due is left out, so its zero never drags the averages down.
        if (!ran) continue;
        stepsMs[step.name] = now() - started;
        if (ran.result !== undefined) results[step.name] = ran.result;
      }
      return { results, stepsMs };
    },
  };
}
