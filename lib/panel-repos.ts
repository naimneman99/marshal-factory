import type { RepoSettingsRow } from "@/db/schema";

/** What the jobs page, the inbox and the backlog need of each registered repo. */
export type PanelRepo = Pick<RepoSettingsRow, "repo" | "display_name" | "enabled" | "is_default">;

export const panelRepos = (rows: readonly RepoSettingsRow[]): PanelRepo[] =>
  rows.map(({ repo, display_name, enabled, is_default }) => ({ repo, display_name, enabled, is_default }));

/**
 * The registry as the server-read stats, heads and PRs depend on it. The onboarding runner rewrites
 * onboarding_detail often, and the timestamps change format between the server render and the feed,
 * so neither counts as a change.
 */
export const registryKey = (rows: readonly RepoSettingsRow[]) =>
  JSON.stringify(
    rows.map((r) => [r.repo, r.display_name, r.is_default, r.enabled, r.provider, r.effort, r.execution, r.autonomy, r.key_prefix, r.onboarding_state]),
  );
