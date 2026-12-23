import type { AgentRow, BacklogIssueRow, MachineRow, RunRow } from "@/db/schema";
import type { PanelJobRow } from "@/lib/panel-jobs";
import { useFeed, type Feed } from "./sealed";

// The live feeds of whole tables. Their queries carry no ORDER BY, which would make Realtime send the
// whole result again for every change (lib/live-queries.ts), so each one's order is set here.

const text = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export const FEED_ORDER = {
  jobs: (a: Pick<PanelJobRow, "claimed_at">, b: Pick<PanelJobRow, "claimed_at">) => b.claimed_at.getTime() - a.claimed_at.getTime(),
  runs: (a: Pick<RunRow, "last_event_at">, b: Pick<RunRow, "last_event_at">) => b.last_event_at.getTime() - a.last_event_at.getTime(),
  agents: (a: Pick<AgentRow, "started_at">, b: Pick<AgentRow, "started_at">) => b.started_at.getTime() - a.started_at.getTime(),
  backlog: (a: Pick<BacklogIssueRow, "id">, b: Pick<BacklogIssueRow, "id">) => text(a.id, b.id),
  machines: (a: Pick<MachineRow, "name" | "id">, b: Pick<MachineRow, "name" | "id">) => text(a.name, b.name) || text(a.id, b.id),
};

/** Newest claim first. */
export const useJobs = (feed: Feed<PanelJobRow>) => useFeed(feed, "/api/live/jobs", FEED_ORDER.jobs);
/** Latest event first. */
export const useRuns = (feed: Feed<RunRow>) => useFeed(feed, "/api/live/runs", FEED_ORDER.runs);
/** Latest start first. */
export const useAgents = (feed: Feed<AgentRow>) => useFeed(feed, "/api/live/agents", FEED_ORDER.agents);
export const useBacklog = (feed: Feed<BacklogIssueRow>) => useFeed(feed, "/api/live/backlog", FEED_ORDER.backlog);
export const useMachines = (feed: Feed<MachineRow>) => useFeed(feed, "/api/live/machines", FEED_ORDER.machines);
