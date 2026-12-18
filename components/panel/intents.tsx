"use client";

import { CheckIcon } from "lucide-react";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Spinner } from "@/components/ui/spinner";
import { toastManager } from "@/components/ui/toast";
import type { MachineRow } from "@/db/schema";
import type { IntentFeedRow } from "@/lib/intent-feed";
import { inboxOutcome, intentState, isInboxIntent, isOpen, type InboxIntentKind } from "@/lib/intent-state";
import { Time } from "./time";

// The live intents feed, shared by everything in the panel that follows a request to the runners:
// the inbox's actions, run detail's Merge and Open in T3, and the board's cards.

type Intents = {
  rows: readonly IntentFeedRow[];
  machineName: (id: string) => string;
  /** Whether this tab saw the intent open, so a request settled long ago does not resurface. */
  followed: (row: IntentFeedRow) => boolean;
  /** Toasts the request's outcome once the runner settles it, even if the item that asked has left the page. */
  track: (intentId: string, onDone?: () => void) => void;
};

const IntentsContext = createContext<Intents>({ rows: [], machineName: (id) => id, followed: () => false, track: () => {} });

export function IntentsProvider({ rows, machineById, children }: { rows: readonly IntentFeedRow[]; machineById: ReadonlyMap<string, MachineRow>; children: ReactNode }) {
  const [seen, setSeen] = useState<ReadonlySet<string>>(() => new Set());
  const unseen = rows.filter((r) => isOpen(r) && !seen.has(r.id));
  if (unseen.length > 0) setSeen(new Set([...seen, ...unseen.map((r) => r.id)]));

  const tracked = useRef(new Map<string, (() => void) | undefined>());
  const [trackTick, setTrackTick] = useState(0);
  const track = useCallback((intentId: string, onDone?: () => void) => {
    tracked.current.set(intentId, onDone);
    setTrackTick((n) => n + 1);
  }, []);

  useEffect(() => {
    for (const [id, onDone] of tracked.current) {
      const row = rows.find((r) => r.id === id);
      if (!row || isOpen(row) || !isInboxIntent(row)) continue;
      tracked.current.delete(id);
      const outcome = inboxOutcome(row);
      if (outcome.status === "done") {
        toastManager.add({ type: "success", title: outcome.message });
        onDone?.();
      } else if (outcome.status === "failed") {
        toastManager.add({ type: "error", title: outcome.message });
      }
    }
  }, [rows, trackTick]);

  const value = useMemo<Intents>(
    () => ({
      rows,
      machineName: (id) => machineById.get(id)?.name ?? id,
      followed: (row) => isOpen(row) || seen.has(row.id),
      track,
    }),
    [rows, machineById, seen, track],
  );
  return <IntentsContext value={value}>{children}</IntentsContext>;
}

export const useIntents = () => useContext(IntentsContext);

/** The newest inbox request on a job or backlog issue that this tab has followed, newest first in the feed. */
export function useInboxIntent(subject: string) {
  const { rows, followed } = useIntents();
  return rows.find((r) => isInboxIntent(r) && (r.job_id === subject || r.issue_id === subject) && followed(r)) as (IntentFeedRow & { kind: InboxIntentKind }) | undefined;
}

const kindLabel = (kind: string) => kind.replaceAll("_", " ");

/** A small line on a job's card while one of its requests is still with a runner. */
export function PendingIntent({ jobId }: { jobId: string | null }) {
  const { rows, machineName } = useIntents();
  const row = jobId === null ? undefined : rows.find((r) => r.job_id === jobId && isOpen(r));
  if (!row) return null;
  const state = intentState(row);
  return (
    <p className="flex items-center gap-1.5 text-xs text-muted-foreground" data-intent={row.id}>
      <Spinner className="size-3" />
      <span className="truncate">
        {kindLabel(row.kind)}
        {state.status === "taken" ? ` · ${machineName(state.machineId)}` : state.status === "failed" ? " · retrying" : " · queued"}
      </span>
    </p>
  );
}

/** Where an inbox request stands: Queued, Taken by a machine, Done, or Failed with when it is tried again. */
export function IntentLine({ row }: { row: (IntentFeedRow & { kind: InboxIntentKind }) | undefined }) {
  const { machineName } = useIntents();
  if (!row) return null;
  const outcome = inboxOutcome(row);
  switch (outcome.status) {
    case "queued":
      return (
        <p className="flex items-center gap-2 text-xs text-muted-foreground" aria-live="polite">
          <Spinner className="size-3" />
          Queued. A runner takes it once it is free; check the Machines page if none is online.
        </p>
      );
    case "taken":
      return (
        <p className="flex items-center gap-2 text-xs text-muted-foreground" aria-live="polite">
          <Spinner className="size-3" />
          Taken by {machineName(outcome.machineId)}.
        </p>
      );
    case "done":
      return (
        <p className="flex items-center gap-2 text-xs text-muted-foreground" aria-live="polite">
          <CheckIcon className="size-3 text-success" />
          Done. {outcome.message}
        </p>
      );
    case "failed":
      return (
        <Alert variant="error">
          <AlertDescription>
            {outcome.message}{" "}
            {outcome.retryAt ? (
              <>
                The runner tries again at <Time date={outcome.retryAt} />.
              </>
            ) : (
              "The runner gave up; press again to retry."
            )}
          </AlertDescription>
        </Alert>
      );
    default: {
      const never: never = outcome;
      throw new Error(`unknown outcome ${JSON.stringify(never)}`);
    }
  }
}
