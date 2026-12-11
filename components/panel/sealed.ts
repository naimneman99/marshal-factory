import type { SealedLiveQuery } from "@neon/realtime/client";
import { useLiveQuery } from "@neon/realtime-react";
import { useCallback, useState } from "react";

export type Feed<Row> = {
  initialData: Row[];
  sealedQuery: SealedLiveQuery<Row>;
};

export type FeedStatus = "live" | "connecting";

/** Renewals must seal the same query, so each live query keeps its own route. */
async function fetchSealed<Row>(path: string) {
  const res = await fetch(path, { method: "POST" });
  if (!res.ok) {
    throw new Error(`Could not fetch the sealed query (${res.status})`);
  }
  return (await res.json()) as SealedLiveQuery<Row>;
}

export function useFeed<Row>(feed: Feed<Row>, path: string) {
  // Server re-renders hand over a fresh sealed object for the same query; keep the first.
  const [query] = useState(feed.sealedQuery);
  const refreshQuery = useCallback(() => fetchSealed<Row>(path), [path]);
  const live = useLiveQuery(query, { refreshQuery, initialData: feed.initialData });
  const status: FeedStatus = live.status === "live" ? "live" : "connecting";
  return { rows: live.data ?? feed.initialData, status };
}
