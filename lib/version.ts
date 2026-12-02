import { z } from "zod";

// Runners on several machines share one database, and any of them may be on an older commit. A
// runner whose database has applied a migration its own checkout does not have runs code that
// reads and writes the older schema, so it stops claiming and launching new jobs until it is rolled
// out; the jobs it already holds are still watched and stopped.

const journalSchema = z.object({ entries: z.array(z.object({ tag: z.string(), when: z.number() })) });

/** The newest migration in a drizzle journal (drizzle/meta/_journal.json): its tag, and its `when`, which drizzle records as created_at once applied. */
export function newestMigration(journal: unknown): { tag: string; at: number } | null {
  const newest = journalSchema.parse(journal).entries.reduce<{ tag: string; when: number } | null>((a, e) => (a && a.when >= e.when ? a : e), null);
  return newest && { tag: newest.tag, at: newest.when };
}

/**
 * How many applied migrations are newer than this checkout's newest. drizzle applies a journal
 * entry only when it is newer than the last one applied, so an older checkout never adds such a row:
 * each one came from a newer checkout.
 */
export const unknownMigrations = (appliedAt: readonly number[], newestAt: number | null) =>
  appliedAt.filter((at) => newestAt === null || at > newestAt).length;

/** What a runner reports in its heartbeat: the commit it runs, its newest migration, and how many applied ones it lacks. */
export const versionReportSchema = z.object({ commit: z.string(), migration: z.string().nullable(), behind: z.number().int().nonnegative() });
export type VersionReport = z.infer<typeof versionReportSchema>;

type Log = (event: string, detail?: Record<string, unknown>) => void;

/**
 * Holds whether the runner is behind its database, rechecked on each tick. `version:behind` is
 * logged when the count of unknown migrations changes, and `version:current` once it is back to none.
 */
export function versionGate({ commit, migration, applied, log }: { commit: string; migration: { tag: string; at: number } | null; applied: () => Promise<number[]>; log: Log }) {
  let behind = 0;
  return {
    async check() {
      const now = unknownMigrations(await applied(), migration?.at ?? null);
      if (now !== behind) log(now > 0 ? "version:behind" : "version:current", { behind: now, commit, migration: migration?.tag ?? null });
      behind = now;
      return { behind: now };
    },
    behind: () => behind > 0,
    report: (): VersionReport => ({ commit, migration: migration?.tag ?? null, behind }),
  };
}
