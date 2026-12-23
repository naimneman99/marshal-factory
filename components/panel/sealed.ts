import type { SealedLiveQuery } from "@neon/realtime/client";
import { useLiveQuery } from "@neon/realtime-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { feedStatus, needsSignIn, SIGN_IN, SignInRequired, type FeedHealth } from "./feed-recovery";
import { useFeedRegistry } from "./realtime-root";

export type Feed<Row> = {
  initialData: Row[];
  sealedQuery: SealedLiveQuery<Row>;
};

export type { FeedStatus } from "./feed-recovery";

/** Renewals must seal the same query, so each live query keeps its own route. */
async function fetchSealed<Row>(path: string) {
  const res = await fetch(path, { method: "POST" });
  if (needsSignIn(res)) {
    window.location.assign(SIGN_IN);
    throw new SignInRequired();
  }
  if (!res.ok) {
    throw new Error(`Could not fetch the sealed query (${res.status})`);
  }
  return (await res.json()) as SealedLiveQuery<Row>;
}

/** `order` sorts the rows of a query that has no ORDER BY of its own; pass one that keeps its identity. */
export function useFeed<Row>(feed: Feed<Row>, path: string, order?: (a: Row, b: Row) => number) {
  // Server re-renders hand over a fresh sealed object for the same query; keep the first while
  // the client lives. A rebuilt client gets a fresh seal, starting from the last rows seen.
  const [source, setSource] = useState({ query: feed.sealedQuery, initialData: feed.initialData });
  const refreshQuery = useCallback(() => fetchSealed<Row>(path), [path]);
  const live = useLiveQuery(source.query, { refreshQuery, initialData: source.initialData });
  const received = live.data ?? source.initialData;
  const rows = useMemo(() => (order ? [...received].sort(order) : received), [received, order]);
  const health: FeedHealth = { status: feedStatus(live.status), error: live.error?.message };

  const lastRows = useRef(rows);
  useEffect(() => {
    lastRows.current = rows;
  }, [rows]);

  const id = useId();
  const { register, report } = useFeedRegistry();
  useEffect(
    () =>
      register(id, async () => {
        const query = await refreshQuery();
        return () => setSource({ query, initialData: [...lastRows.current] });
      }),
    [register, id, refreshQuery],
  );
  useEffect(() => report(id, { status: health.status, error: health.error }), [report, id, health.status, health.error]);

  return { rows, ...health };
}
