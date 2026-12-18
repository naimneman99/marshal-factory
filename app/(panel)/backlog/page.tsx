import { cookies } from "next/headers";
import { connection } from "next/server";
import { Suspense } from "react";
import { Backlog } from "@/components/panel/backlog";
import { PageSkeleton, RowsSkeleton } from "@/components/panel/skeletons";
import { backlogQuery, load, repoSettingsQuery } from "@/lib/live-queries";
import { REPO_FILTER_COOKIE, repoFilter } from "@/lib/repo-filter";

async function Panel({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await connection();
  const [{ repo }, backlog, repos, jar] = await Promise.all([searchParams, load(backlogQuery()), load(repoSettingsQuery()), cookies()]);
  return (
    <Backlog
      backlog={backlog}
      repo={repoFilter(repo, jar.get(REPO_FILTER_COOKIE)?.value)}
      repos={repos}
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
