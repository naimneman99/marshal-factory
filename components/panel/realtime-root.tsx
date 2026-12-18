"use client";

import { createRealtimeClient, type RealtimeClient } from "@neon/realtime/client";
import { drizzleParsers } from "@neon/realtime-drizzle/client";
import { RealtimeProvider } from "@neon/realtime-react";
import { useRouter } from "next/navigation";
import { createContext, use, useEffect, useRef, useState, type ReactNode } from "react";
import { feedRecovery, type FeedHealth } from "./feed-recovery";

/** Fetches a fresh seal and returns the state update that subscribes with it. */
type Reseal = () => Promise<() => void>;

type FeedRegistry = {
  register: (id: string, reseal: Reseal) => () => void;
  report: (id: string, health: FeedHealth) => void;
};

const FeedRegistryContext = createContext<FeedRegistry | null>(null);

export function useFeedRegistry() {
  const registry = use(FeedRegistryContext);
  if (!registry) throw new Error("useFeedRegistry requires a RealtimeRoot");
  return registry;
}

const connect = () =>
  createRealtimeClient({
    url: process.env.NEXT_PUBLIC_NEON_REALTIME_URL!,
    parsers: { ...drizzleParsers },
  });

export function RealtimeRoot({ children }: { children: ReactNode }) {
  // Created in the tree, not at module level: the server render must never open a socket.
  const [client, setClient] = useState<RealtimeClient>(connect);
  const router = useRouter();
  const [{ registry, recovery }] = useState(() => {
    const reseals = new Map<string, Reseal>();
    const health = new Map<string, FeedHealth>();
    const recovery = feedRecovery({
      // A failed client cannot be revived and the first seals have expired by now, so every
      // feed subscribes again on a new client with a fresh seal, in one render.
      rebuild: async (signal) => {
        const updates = await Promise.all([...reseals.values()].map((reseal) => reseal()));
        // The panel unmounted while the seals were in flight: build no client nobody would close.
        if (signal.aborted) return;
        const next = connect();
        // close() is idempotent, so a second call of this updater in strict mode is harmless.
        setClient((old) => {
          old.close();
          return next;
        });
        for (const update of updates) update();
      },
      refresh: () => router.refresh(),
      isDown: () => [...health.values()].some((h) => h.status !== "live"),
      schedule: (run, ms) => {
        const timer = setTimeout(run, ms);
        return () => clearTimeout(timer);
      },
      now: () => Date.now(),
    });
    const registry: FeedRegistry = {
      register(id, reseal) {
        reseals.set(id, reseal);
        return () => {
          reseals.delete(id);
          health.delete(id);
        };
      },
      report(id, feed) {
        health.set(id, feed);
        if (feed.status === "error") recovery.failed();
        else if ([...health.values()].every((h) => h.status === "live")) recovery.live();
      },
    };
    return { registry, recovery };
  });
  useEffect(() => {
    const onVisibility = () => (document.visibilityState === "hidden" ? recovery.hidden() : recovery.visible());
    window.addEventListener("online", recovery.online);
    document.addEventListener("visibilitychange", onVisibility);
    recovery.start();
    return () => {
      window.removeEventListener("online", recovery.online);
      document.removeEventListener("visibilitychange", onVisibility);
      recovery.stop();
    };
  }, [recovery]);
  const closing = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => {
    clearTimeout(closing.current);
    // Deferred, since a strict-mode remount runs this setup again at once and keeps the same client.
    return () => {
      closing.current = setTimeout(() => client.close());
    };
  }, [client]);

  return (
    <FeedRegistryContext value={registry}>
      <RealtimeProvider client={client}>{children}</RealtimeProvider>
    </FeedRegistryContext>
  );
}
