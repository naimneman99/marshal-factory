import type { BuiltinIntentKind } from "../lib/intent-kinds";
import type { RunnerContext } from "./context";
import { intentDispatcher, intentRegistry, type IntentDefinition } from "./intents";
import { stepScheduler, type Step } from "./scheduler";

// What a plugin adds to the runner. factory.plugins.ts lists the enabled ones, built-in and mods
// alike; nothing is loaded from disk.

/**
 * Work that runs as its own step on the serial queue rather than inside the tick, so a slow one
 * never pushes the tick past its timeout.
 *   tick   after every tick, in plugin order
 *   start  once, when the daemon has subscribed to realtime
 *   once   once in a `--once` run, after its reconcile
 */
export type Pass = {
  name: string;
  on: readonly ("tick" | "start" | "once")[];
  /** Asked each time; a pass that is off is not queued. */
  enabled?: () => boolean;
  run: (ctx: RunnerContext) => Promise<unknown>;
};

export type Plugin = {
  name: string;
  intents?: readonly IntentDefinition[];
  steps?: readonly Step<RunnerContext>[];
  passes?: readonly Pass[];
};

export const defineStep = (step: Step<RunnerContext>) => step;

type KindsOf<P> = P extends { intents: readonly (infer D)[] } ? (D extends { kind: infer K } ? K : never) : never;
/** The built-in intent kinds none of these plugins handles. */
export type Unhandled<P extends readonly Plugin[]> = Exclude<BuiltinIntentKind, KindsOf<P[number]>>;
/** Fails to compile, naming the type, unless it is never. */
export type MustBeNever<T extends never> = T;

/**
 * Wires the plugins to a runner: the intent registry and the tick's steps are checked here, so a
 * missing handler, a duplicate, an unknown step name or a cycle stops the runner at startup.
 */
export function loadPlugins(plugins: readonly Plugin[], ctx: RunnerContext) {
  const registry = intentRegistry(plugins.flatMap((plugin) => plugin.intents ?? []));
  const tick = stepScheduler(plugins.flatMap((plugin) => plugin.steps ?? []), ctx);
  const passes = plugins.flatMap((plugin) => plugin.passes ?? []);
  return {
    registry,
    takeIntents: intentDispatcher(ctx, registry),
    tick,
    /** Queues the passes for this moment, each as its own step; settles when they have run. */
    queuePasses(on: Pass["on"][number]) {
      const due = passes.filter((pass) => pass.on.includes(on) && pass.enabled?.() !== false);
      return Promise.all(due.map((pass) => ctx.serial(pass.name, () => pass.run(ctx))));
    },
  };
}
