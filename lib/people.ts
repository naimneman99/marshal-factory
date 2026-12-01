import { eq, isNull, or } from "drizzle-orm";
import { jobs, type PersonRow } from "../db/schema";
import type { SourcePerson } from "./sources/types";

// Who works a ticket. The factory is shared by a few people, each with a runner on their own
// machine. A ticket's assignee in its source picks the person (jobs.responsible_id), and only that
// person's runner launches it; an unassigned ticket, or one assigned to someone who runs no
// runner, goes to any runner with room. A ticket whose person's runner is offline waits:
// reassigning it in the source is the handover.

export const normalEmail = (email: string) => email.trim().toLowerCase();

/** The person a source names, by source id first and email second; null for nobody or someone who is no one's runner. */
export function matchPerson(people: readonly Pick<PersonRow, "id" | "email" | "linear_user_id" | "github_login">[], who: SourcePerson | null | undefined): string | null {
  if (!who) return null;
  const byId =
    (who.linearUserId && people.find((p) => p.linear_user_id === who.linearUserId)) ||
    (who.githubLogin && people.find((p) => p.github_login?.toLowerCase() === who.githubLogin!.toLowerCase()));
  if (byId) return byId.id;
  const email = who.email ? normalEmail(who.email) : null;
  return (email && people.find((p) => p.email === email)?.id) || null;
}

/** Whether a runner working for `person` may launch a job; a runner that names nobody takes only unassigned jobs. */
export const mayLaunch = (responsibleId: string | null, person: string | null | undefined) => responsibleId === null || responsibleId === (person ?? null);

/** mayLaunch as a condition on jobs. */
export const mayLaunchSql = (person: string | null | undefined) => (person ? or(isNull(jobs.responsible_id), eq(jobs.responsible_id, person)) : isNull(jobs.responsible_id));
