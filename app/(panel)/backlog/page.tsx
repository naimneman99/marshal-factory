import { cookies } from "next/headers";
import { connection } from "next/server";
import { Suspense } from "react";
import { Backlog } from "@/components/panel/backlog";
import { PageSkeleton, RowsSkeleton } from "@/components/panel/skeletons";
import { db } from "@/db/client";
import { backlogQuery, load } from "@/lib/live-queries";
import { REPO_FILTER_COOKIE, repoFilter } from "@/lib/repo-filter";
import { readRegistry } from "@/lib/repositories";

async function Panel({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await connection();
  const [{ repo }, backlog, jar] = await Promise.all([searchParams, load(backlogQuery()), cookies()]);
  // After the load, which checks the owner.
  const registry = await readRegistry(db);
  return (
    <Backlog
      backlog={backlog}
      repo={repoFilter(repo, jar.get(REPO_FILTER_COOKIE)?.value)}
      registry={registry.map((r) => ({ repo: r.repo, display_name: r.display_name, enabled: r.enabled, is_default: r.is_default }))}
    />
  );
}

export default function BacklogPage(props: PageProps<"/backlog">) {
  return (
    <Suspense
      fallback={
        <PageSkeleton title="Backlog">
          <RowsSkeleton />
        </PageSkeleton>
      }
    >
      <Panel searchParams={props.searchParams} />
    </Suspense>
  );
}
