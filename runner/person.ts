import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { db } from "../db/client";
import { machines, people } from "../db/schema";
import { normalEmail } from "../lib/people";
import { allSources } from "../lib/sources";
import type { SourcePerson } from "../lib/sources/types";
import { config } from "./config";

// Who this runner works for: factory.person, an email. Its people row is what a ticket's assignee
// is matched to (lib/people.ts), so this runner launches that person's tickets and unassigned ones.
// A runner that names nobody launches only unassigned tickets.

type Log = (event: string, detail?: Record<string, unknown>) => void;

/**
 * Creates the person's row when it is missing and returns its id. A source id is recorded only
 * when the source's viewer has the same email: a runner using someone else's key must not claim
 * their tickets. The display name is set once, so a later rename in the source changes nothing.
 */
export async function upsertPerson(email: string, seen: SourcePerson | null = null, now = new Date()) {
  const address = normalEmail(email);
  const own = seen?.email && normalEmail(seen.email) === address ? seen : null;
  const ids = { ...(own?.linearUserId && { linear_user_id: own.linearUserId }), ...(own?.githubLogin && { github_login: own.githubLogin }) };
  const [row] = await db
    .insert(people)
    .values({ id: randomUUID(), email: address, display_name: own?.name?.trim() || address.split("@")[0]!, ...ids, created_at: now, updated_at: now })
    .onConflictDoUpdate({ target: people.email, set: { ...ids, updated_at: now } })
    .returning({ id: people.id });
  return row!.id;
}

let person: Promise<string | null> | undefined;

/** This runner's person's id, null when factory.person is unset; a failed lookup is tried again on the next call. */
export function thisPerson(): Promise<string | null> {
  const email = config.factory.person;
  if (!email) return Promise.resolve(null);
  person ??= upsertPerson(email).catch((error: unknown) => {
    person = undefined;
    throw error;
  });
  return person;
}

/** What the sources say about the person whose keys this runner holds; a source that fails says nothing. */
async function viewer(log: Log): Promise<SourcePerson | null> {
  let seen: SourcePerson | null = null;
  for (const source of allSources()) {
    if (!source.viewer) continue;
    try {
      seen = { ...(seen ?? {}), ...(await source.viewer()) };
    } catch (error) {
      log("person:viewer-failed", { source: source.source, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return seen;
}

/**
 * At startup: records factory.person in people with the source ids its keys show, and marks this
 * machine as theirs, or as no one's when the config names nobody. The machine row comes from the
 * startup heartbeat; without it only the mark is skipped, and routing, which reads the config, still holds.
 */
export async function registerPerson(machineId: string, log: Log, readViewer: (log: Log) => Promise<SourcePerson | null> = viewer) {
  const email = config.factory.person;
  const seen = email ? await readViewer(log) : null;
  const id = email ? await upsertPerson(email, seen) : null;
  if (email && seen?.email && normalEmail(seen.email) !== normalEmail(email)) {
    log("person:other-viewer", { person: email, viewer: seen.email, note: "the source key is someone else's, so their source id is not recorded for this person" });
  }
  person = Promise.resolve(id);
  const marked = await db.update(machines).set({ person_id: id }).where(eq(machines.id, machineId)).returning({ id: machines.id });
  return { person: email ?? null, id, machine: marked.length > 0 ? "marked" : "missing" };
}
