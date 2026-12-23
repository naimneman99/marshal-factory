import { getTableColumns } from "drizzle-orm";
import { jobs, type JobRow } from "@/db/schema";

// The jobs columns the panel's live feed carries: all but the issue's text and the runner's own
// bookkeeping, which the panel shows nowhere and every page load would read.

const UNSHOWN = [
  "description",
  "source_state",
  "writeback",
  "synced_event_id",
  "delivered_reply_ids",
  "delivered_feedback_ids",
  "previous_failure",
  "resume_context",
  "conflict_head",
] as const satisfies (keyof JobRow)[];
type Unshown = (typeof UNSHOWN)[number];

type JobColumns = ReturnType<typeof getTableColumns<typeof jobs>>;
const unshown = new Set<string>(UNSHOWN);
export const panelJobColumns = Object.fromEntries(Object.entries(getTableColumns(jobs)).filter(([name]) => !unshown.has(name))) as Omit<JobColumns, Unshown>;

export type PanelJobRow = Omit<JobRow, Unshown>;
