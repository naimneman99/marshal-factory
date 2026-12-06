import { eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { z } from "zod";
import * as schema from "@/db/schema";
import { repoSettings, settings, type RepoSettingsRow, type SettingsRow } from "@/db/schema";
import { isOwner, type SessionUser } from "@/lib/auth/owner";
import { DEFAULT_EXECUTION, executionSchema, type Execution } from "@/lib/execution";
import { effortOf, effortSchema, supportsEffort, type Effort, type Harness } from "@/lib/harness";
import { autonomySchema, DEFAULT_POLICY, type Autonomy, type RepoPolicy } from "@/lib/merge-decision";
import { DEFAULT_ROUTING, parseRouting, routingSchema, type Routing } from "@/lib/routing";

// The panel's factory settings: which T3 provider instance and model new threads start on, and
// where, and the model and effort each role's subagents run on. The runner reads them on every
// launch pass and falls back to its config when none are saved.
// Per repo, how far the factory may merge on its own; see lib/merge-decision.ts.

export const SETTINGS_ID = "factory";

type Db = NodePgDatabase<typeof schema>;

export const settingsInputSchema = z.object({
  provider: z.string().trim().min(1, "Pick a harness."),
  model: z.string().trim().min(1, "Pick a model."),
  /** The reasoning effort threads start with; null or absent leaves it to T3. */
  effort: effortSchema.nullish(),
  execution: executionSchema.default(DEFAULT_EXECUTION),
  routing: routingSchema.default(DEFAULT_ROUTING),
});
export type SettingsInput = z.input<typeof settingsInputSchema>;

/** A harness to start a thread on; without `effort`, T3 picks the model's default. */
export type HarnessChoice = { provider: string; model: string; effort?: Effort };
/** Where the harness came from: the panel's Settings, the runner config's default or this machine's pin, or the job's repo default. */
export type EffectiveHarness = HarnessChoice & { from: "settings" | "config" | "machine" | "repo" };
/** What writeSettings saves; an absent effort, execution or routing leaves the saved one, a null effort clears it. */
export type SettingsChoice = { provider: string; model: string; effort?: Effort | null; execution?: Execution; routing?: Routing };

export async function readSettings(database: Db): Promise<SettingsRow | null> {
  const [row] = await database.select().from(settings).where(eq(settings.id, SETTINGS_ID));
  return row ?? null;
}

export async function writeSettings(database: Db, choice: SettingsChoice, by: string, at: Date) {
  const values = {
    provider: choice.provider,
    model: choice.model,
    ...(choice.effort !== undefined && { effort: choice.effort }),
    ...(choice.execution && { execution: choice.execution }),
    ...(choice.routing && { routing: choice.routing }),
    updated_at: at,
    updated_by: by,
  };
  await database
    .insert(settings)
    .values({ id: SETTINGS_ID, ...values })
    .onConflictDoUpdate({ target: settings.id, set: values });
}

/**
 * The harness before a repo default and the ticket's labels go over it: this machine's pinned
 * `factory.harness`, else the panel's Settings, else the runner config's provider and model. The
 * effort comes from the same source as the harness, since one chosen for another harness may not apply.
 */
export const resolveHarness = (saved: SettingsRow | null, config: HarnessChoice & { harness?: HarnessChoice }): EffectiveHarness =>
  config.harness
    ? { provider: config.harness.provider, model: config.harness.model, ...effortOf(config.harness.effort), from: "machine" }
    : saved
      ? { provider: saved.provider, model: saved.model, ...effortOf(saved.effort), from: "settings" }
      : { provider: config.provider, model: config.model, ...effortOf(config.effort), from: "config" };

export const resolveExecution = (saved: SettingsRow | null): Execution => saved?.execution ?? DEFAULT_EXECUTION;

/** The routing a launch names: the saved one, each role at its default where none is saved. */
export const resolveRouting = (saved: SettingsRow | null): Routing => parseRouting(saved?.routing);

export type SettingsDeps = {
  user: () => Promise<SessionUser | null | undefined>;
  /** What the machines report; null when none has reported its harnesses yet. */
  harnesses: () => Promise<Harness[] | null>;
  save: (choice: { provider: string; model: string; effort: Effort | null; execution: Execution; routing: Routing }, by: string) => Promise<void>;
};

export type SettingsOutcome = { ok: true } | { ok: false; status: 400 | 403 | 502; message: string };

export const readRepoSettings = (database: Db): Promise<RepoSettingsRow[]> => database.select().from(repoSettings);

/** The repo's merge policy: its saved row over the defaults. */
export function resolvePolicy(rows: readonly RepoSettingsRow[], repo: string): RepoPolicy {
  const row = rows.find((r) => r.repo === repo);
  if (!row) return DEFAULT_POLICY;
  return {
    autonomy: autonomySchema.catch("off").parse(row.autonomy),
    requireBugbot: row.require_bugbot,
  };
}

/** Sets a repo's autonomy, adding its row if it has none; the panel edits it with the rest of the repo in lib/repositories.ts. */
export async function writeRepoAutonomy(database: Db, { repo, autonomy }: { repo: string; autonomy: Autonomy }, by: string, at: Date) {
  await database
    .insert(repoSettings)
    .values({ repo, autonomy, updated_at: at, updated_by: by })
    .onConflictDoUpdate({ target: repoSettings.repo, set: { autonomy, updated_at: at, updated_by: by } });
}

export async function saveSettings(deps: SettingsDeps, input: unknown): Promise<SettingsOutcome> {
  const user = await deps.user();
  if (!user || !isOwner(user)) return { ok: false, status: 403, message: "Only the factory owner can change settings." };
  const parsed = settingsInputSchema.safeParse(input);
  if (!parsed.success) return { ok: false, status: 400, message: parsed.error.issues[0]?.message ?? "The settings are not valid." };
  const { provider, model, execution, routing } = parsed.data;
  const effort = parsed.data.effort ?? null;
  const harnesses = await deps.harnesses();
  if (harnesses) {
    const harness = harnesses.find((h) => h.id === provider && h.enabled);
    if (!harness) return { ok: false, status: 400, message: `No machine reports an enabled harness ${provider}.` };
    if (!harness.models.some((m) => m.slug === model)) return { ok: false, status: 400, message: `${harness.name} has no model ${model}.` };
    if (effort && !supportsEffort(harness.driver)) return { ok: false, status: 400, message: `${harness.name} takes no reasoning effort. Leave it to T3's default.` };
  }
  try {
    await deps.save({ provider, model, effort, execution, routing }, user.email);
    return { ok: true };
  } catch (error) {
    return { ok: false, status: 502, message: `Could not save the settings: ${error instanceof Error ? error.message : String(error)}` };
  }
}
