import { sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type * as schema from "../db/schema";

// What GitHub said about the factory's repos, read from the App's stored deliveries
// (webhook_deliveries) instead of from jobs. That covers work done outside the factory too: a
// PR someone opened and merged by hand, and the push to the default branch it caused. Reads only:
// the ingest Function already keeps every delivery, so there is nothing new to write. GitHub may
// deliver late or redeliver (an "opened" after its "closed"), so the newest is by GitHub's own
// clock (the push's pushed_at, the PR's updated_at), never by when the delivery arrived.

type Db = NodePgDatabase<typeof schema>;

/** The newest push GitHub reported to a repo's default branch. */
export type MainHead = { repo: string; branch: string; sha: string; at: Date };

export type PullRequestState = "open" | "merged" | "closed";

/** A pull request as its newest delivery left it. factory is true when a factory job opened it. */
export type PullRequest = {
  repo: string;
  number: number;
  url: string;
  title: string;
  author: string | null;
  state: PullRequestState;
  /** When the factory last heard about the PR. */
  at: Date;
  mergeSha: string | null;
  factory: boolean;
};

type HeadRow = { repo: string; branch: string; sha: string; at: Date | string };

/** Each repo's newest default-branch head, one row per repo (GitHub's casing of the name). */
export async function readMainHeads(database: Db): Promise<MainHead[]> {
  const { rows } = await database.execute<HeadRow>(sql`
    select distinct on (lower(payload->'repository'->>'full_name'))
      payload->'repository'->>'full_name' as repo,
      payload->'repository'->>'default_branch' as branch,
      payload->>'after' as sha,
      coalesce(to_timestamp((payload->'repository'->>'pushed_at')::bigint), received_at) as at
    from webhook_deliveries
    where source = 'github' and event = 'push'
      and payload->>'ref' = 'refs/heads/' || (payload->'repository'->>'default_branch')
      and coalesce((payload->>'deleted')::boolean, false) = false
    order by lower(payload->'repository'->>'full_name'), (payload->'repository'->>'pushed_at')::bigint desc nulls last, received_at desc`);
  return rows.map((r) => ({ ...r, at: new Date(r.at) }));
}

type PrRow = Omit<PullRequest, "state" | "at"> & { open: boolean; merged: boolean; at: Date | string };

/** Every PR GitHub told the factory about, newest first; outsideOnly drops the ones a factory job opened. */
export async function readPullRequests(database: Db, { limit = 50, outsideOnly = false }: { limit?: number; outsideOnly?: boolean } = {}): Promise<PullRequest[]> {
  const { rows } = await database.execute<PrRow>(sql`
    select * from (
      select distinct on (d.payload->'pull_request'->>'html_url')
        d.payload->'repository'->>'full_name' as repo,
        (d.payload->'pull_request'->>'number')::int as number,
        d.payload->'pull_request'->>'html_url' as url,
        d.payload->'pull_request'->>'title' as title,
        d.payload->'pull_request'->'user'->>'login' as author,
        d.payload->'pull_request'->>'state' = 'open' as open,
        d.payload->'pull_request'->>'merged_at' is not null as merged,
        d.payload->'pull_request'->>'merge_commit_sha' as "mergeSha",
        coalesce((d.payload->'pull_request'->>'updated_at')::timestamptz, d.received_at) as at,
        exists (select 1 from jobs j where j.pr_url = d.payload->'pull_request'->>'html_url') as factory
      from webhook_deliveries d
      where d.source = 'github' and d.event = 'pull_request'
      order by d.payload->'pull_request'->>'html_url', (d.payload->'pull_request'->>'updated_at')::timestamptz desc nulls last, d.received_at desc
    ) latest
    where ${outsideOnly ? sql`not factory` : sql`true`}
    order by at desc
    limit ${limit}`);
  return rows.map(({ open, merged, mergeSha, ...r }) => ({
    ...r,
    state: pullRequestState(open, merged),
    mergeSha: merged ? mergeSha : null,
    at: new Date(r.at),
  }));
}

export const pullRequestState = (open: boolean, merged: boolean): PullRequestState => (open ? "open" : merged ? "merged" : "closed");

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** A repo's entry in rows keyed by repo name, GitHub's casing or not. */
export const forRepo = <T extends { repo: string }>(rows: readonly T[], repo: string) => rows.filter((r) => same(r.repo, repo));
