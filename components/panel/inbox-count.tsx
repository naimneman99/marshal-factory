"use client";

import { useMemo } from "react";
import { Badge } from "@/components/ui/badge";
import type { BacklogIssueRow } from "@/db/schema";
import type { PanelJobRow } from "@/lib/panel-jobs";
import { splitArchived } from "@/lib/archive";
import { inboxItems } from "@/lib/inbox";
import { useBacklog, useJobs } from "./feeds";
import type { Feed } from "./sealed";

/** How many inbox items wait on the owner, live; a dot on the icon while the rail is collapsed. */
export function InboxCount({ jobs, backlog }: { jobs: Feed<PanelJobRow>; backlog: Feed<BacklogIssueRow> }) {
  const { rows } = useJobs(jobs);
  const { rows: issues } = useBacklog(backlog);
  const count = useMemo(() => inboxItems(splitArchived(rows).shown, issues).length, [rows, issues]);
  if (count === 0) return null;
  return (
    <>
      <Badge variant="secondary" size="sm" className="tabular-nums in-data-collapsed:hidden" aria-label={`${count} waiting on you`}>
        {count}
      </Badge>
      <span aria-hidden className="absolute top-1.5 left-6 hidden size-1.5 rounded-full bg-primary in-data-collapsed:block" />
    </>
  );
}
