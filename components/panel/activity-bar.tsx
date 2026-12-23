"use client";

import { useMemo, useState } from "react";
import { Sheet, SheetPopup, SheetTitle } from "@/components/ui/sheet";
import type { MachineRow } from "@/db/schema";
import { runnerState, type ActivityLine, type RunnerState } from "@/lib/activity";
import { parseHeartbeat, UNKNOWN } from "@/lib/machine";
import { cn } from "@/lib/utils";
import { useMachines } from "./feeds";
import type { Feed } from "./sealed";
import { useNow } from "./time";

type Runner = { id: string; name: string; state: RunnerState; lines: ActivityLine[] };

const DOT: Record<RunnerState["kind"], string> = {
  idle: "bg-success",
  busy: "animate-pulse bg-info",
  offline: "bg-destructive",
};

const seconds = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 120 ? `${s} s` : `${Math.round(s / 60)} min`;
};

const clock = (date: Date, withSeconds = false) =>
  date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", second: withSeconds ? "2-digit" : undefined, hour12: false });

function since(date: Date, now: number) {
  const today = new Date(now).toDateString() === date.toDateString();
  return today ? clock(date) : `${date.toLocaleDateString("en-GB", { day: "numeric", month: "short" })} ${clock(date)}`;
}

/** Tick steps are the common case, so their prefix goes; an intent keeps its own. */
const stepLabel = (step: string) => step.replace(/^tick:/, "");

function stateText(state: RunnerState, now: number) {
  switch (state.kind) {
    case "offline":
      return `Runner offline since ${since(state.since, now)}`;
    case "idle":
      return state.nextTickAt ? `Idle · next tick in ${seconds(state.nextTickAt.getTime() - now)}` : "Idle";
    case "busy":
      return `Working · ${stepLabel(state.step)} ${seconds(now - state.since.getTime())}${state.waiting > 0 ? ` · ${state.waiting} waiting` : ""}`;
  }
}

function RunnerLine({ runner, now, named }: { runner: Runner; now: number; named: boolean }) {
  return (
    <span className={cn("flex min-w-0 items-center gap-1.5", runner.state.kind === "offline" && "text-destructive")}>
      <span className={cn("size-1.5 shrink-0 rounded-full", DOT[runner.state.kind])} />
      <span className="truncate tabular-nums">
        {named && <span className="font-medium">{runner.name}: </span>}
        {stateText(runner.state, now)}
      </span>
    </span>
  );
}

function Log({ runners, named }: { runners: Runner[]; named: boolean }) {
  const lines = runners
    .flatMap((r) => r.lines.map((line) => ({ ...line, machine: r.name, key: `${r.id}:${line.at}:${line.event}` })))
    .sort((a, b) => b.at.localeCompare(a.at));
  if (lines.length === 0) return <p className="px-4 py-6 text-muted-foreground">No steps yet.</p>;
  return (
    <ol className="font-mono text-xs">
      {lines.map((line) => (
        <li key={line.key} className="flex gap-3 border-b px-4 py-1 last:border-b-0">
          <time dateTime={line.at} className="shrink-0 text-muted-foreground tabular-nums">
            {clock(new Date(line.at), true)}
          </time>
          {named && <span className="w-24 shrink-0 truncate text-muted-foreground">{line.machine}</span>}
          <span className="min-w-0 flex-1 truncate">{line.event}</span>
          <span className="shrink-0 text-muted-foreground tabular-nums">{line.ms} ms</span>
          <span className={cn("w-9 shrink-0 text-end", line.summary === "error" ? "text-destructive" : "text-success")}>{line.summary}</span>
        </li>
      ))}
    </ol>
  );
}

/** The left of the status bar: what each runner is doing, which opens their last steps in a drawer. */
export function ActivityBar({ machines }: { machines: Feed<MachineRow> }) {
  const { rows } = useMachines(machines);
  const now = useNow(1_000);
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState<string | null>(null);

  const runners = useMemo(
    () =>
      now === null
        ? null
        : rows.map((m): Runner => {
            const tick = parseHeartbeat(m.heartbeat)?.tickSeconds;
            return {
              id: m.id,
              name: m.name,
              state: runnerState({ lastSeenAt: m.last_seen_at, activity: m.activity, tickSeconds: tick === undefined || tick === UNKNOWN ? null : tick }, now),
              lines: m.activity?.lines ?? [],
            };
          }),
    [rows, now],
  );

  // The clock only exists after hydration, so the server and the first paint show no state.
  if (runners === null || now === null) return <ActivityBarFallback />;
  const named = runners.length > 1;
  // A machine that left the feed drops its filter, so the drawer never filters to nothing.
  const active = runners.some((r) => r.id === filter) ? filter : null;
  const shown = runners.filter((r) => active === null || r.id === active);

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label="Runner activity"
        aria-haspopup="dialog"
        className="-mx-1.5 flex h-7 min-w-0 shrink items-center gap-3 rounded-md px-1.5 outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
      >
        {runners.length === 0 ? <span className="truncate">No runner yet</span> : runners.map((r) => <RunnerLine key={r.id} runner={r} now={now} named={named} />)}
      </button>
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetPopup side="bottom" className="h-[min(28rem,70svh)]">
          <div className="flex shrink-0 flex-col gap-2 border-b px-4 pt-3 pb-2.5 pe-12 text-xs">
            <SheetTitle className="text-sm font-medium">Runner log</SheetTitle>
            {runners.map((r) => (
              <RunnerLine key={r.id} runner={r} now={now} named={named} />
            ))}
            {named && (
              <div role="radiogroup" aria-label="Machine" className="flex flex-wrap gap-1">
                {[{ id: null, name: "All" }, ...runners].map(({ id, name }) => (
                  <button
                    key={id ?? "all"}
                    type="button"
                    role="radio"
                    aria-checked={active === id}
                    onClick={() => setFilter(id)}
                    className={cn(
                      "h-6 rounded-md border px-2 outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      active === id ? "bg-accent text-foreground" : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {name}
                  </button>
                ))}
              </div>
            )}
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto">
            <Log runners={shown} named={named && active === null} />
          </div>
        </SheetPopup>
      </Sheet>
    </>
  );
}

export function ActivityBarFallback() {
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <span className="size-1.5 shrink-0 rounded-full bg-muted-foreground/40" />
      <span className="truncate">Runner</span>
    </span>
  );
}
