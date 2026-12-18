import { connection } from "next/server";
import { Suspense } from "react";
import { Repositories } from "@/components/panel/repositories";
import { PageSkeleton, RowsSkeleton } from "@/components/panel/skeletons";
import { db } from "@/db/client";
import { readMainHeads, readPullRequests } from "@/lib/github-activity";
import { jobsQuery, load, machinesQuery, repoSettingsQuery } from "@/lib/live-queries";
import { modalEnvConfigured } from "@/lib/modal-secrets";
import { REPO_NAME } from "@/lib/repo-name";
import { readRepoStats } from "@/lib/repositories";

async function Panel({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await connection();
  // load checks the owner before anything is read.
  const [machines, jobs, registry] = await Promise.all([load(machinesQuery()), load(jobsQuery()), load(repoSettingsQuery())]);
  // Aggregates and GitHub reads, so they cannot be live; the page refreshes them when the registry changes.
  const [stats, heads, pullRequests, { repo }] = await Promise.all([
    readRepoStats(db),
    readMainHeads(db),
    readPullRequests(db, { limit: 200 }),
    searchParams,
  ]);
  const selected = typeof repo === "string" && REPO_NAME.test(repo) ? repo : undefined;
  return (
    <Repositories
      registry={registry}
      stats={stats}
      heads={heads}
      pullRequests={pullRequests}
      machines={machines}
      jobs={jobs}
      selected={selected}
      panelTakesSecrets={modalEnvConfigured()}
    />
  );
}

export default function RepositoriesPage(props: PageProps<"/repositories">) {
  return (
    <Suspense fallback={<PageSkeleton title="Repositories"><RowsSkeleton /></PageSkeleton>}>
      <Panel searchParams={props.searchParams} />
    </Suspense>
  );
}
