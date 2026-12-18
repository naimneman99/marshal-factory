import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef } from "react";
import type { RepoSettingsRow } from "@/db/schema";
import { panelRepos, registryKey, type PanelRepo } from "@/lib/panel-repos";
import { useFeed, type Feed } from "./sealed";

export const REPOS_PATH = "/api/live/repos";

/**
 * The registry's repo names and flags, live. The array keeps its identity until one of those changes,
 * so the runner's onboarding writes leave the pages built on it alone.
 */
export function usePanelRepos(feed: Feed<RepoSettingsRow>) {
  const { rows, status, error } = useFeed(feed, REPOS_PATH);
  const key = JSON.stringify(panelRepos(rows));
  const repos = useMemo(() => JSON.parse(key) as PanelRepo[], [key]);
  return { repos, status, error };
}

/** How long registry changes gather before the page re-reads what the server reads around it. */
export const REGISTRY_REFRESH_MS = 1_000;

/** One router.refresh() per burst of registry changes, so server-read data follows the live registry. */
export function useRefreshOnRegistryChange(rows: readonly RepoSettingsRow[]) {
  const router = useRouter();
  const key = registryKey(rows);
  const seen = useRef(key);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    if (key === seen.current) return;
    seen.current = key;
    // Not reset by later changes, so a busy runner cannot hold the refresh off.
    timer.current ??= setTimeout(() => {
      timer.current = undefined;
      router.refresh();
    }, REGISTRY_REFRESH_MS);
  }, [key, router]);
  useEffect(() => () => clearTimeout(timer.current), []);
}
