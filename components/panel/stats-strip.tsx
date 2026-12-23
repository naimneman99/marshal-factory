"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import type { AgentRow, MachineRow } from "@/db/schema";
import type { PanelJobRow } from "@/lib/panel-jobs";
import { INBOX_KINDS, type InboxKind } from "@/lib/inbox";
import { parseHeartbeat, UNKNOWN } from "@/lib/machine";
import { currentPercent, freshestPlanUsage, type PlanUsage } from "@/lib/plan-usage";
import { cn } from "@/lib/utils";
import { matchesFilter, type BoardCard, type JobFilter } from "./cards";
import { StatusDot } from "./status-dot";
import { useAfterHydration, useNow } from "./time";

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

const KIND_WORDS: Record<InboxKind, [string, string]> = {
  question: ["question", "questions"],
  revert_failed: ["failed revert", "failed reverts"],
  stop_unconfirmed: ["unconfirmed stop", "unconfirmed stops"],
  handover: ["review", "reviews"],
  brief: ["incomplete brief", "incomplete briefs"],
  failed: ["failure", "failures"],
  ready: ["issue ready to start", "issues ready to start"],
  needs_you: ["issue blocked on you", "issues blocked on you"],
};

/** A reading older than this says when it was taken, since the runner stopped sending fresher ones. */
const STALE_MS = 15 * 60_000;

/** One tile: a button that filters the jobs page, a link to where the number lives, or plain. */
function Tile({
  label,
  value,
  note,
  tone,
  pressed,
  onClick,
  href,
  title,
  children,
}: {
  label: string;
  value: ReactNode;
  note: ReactNode;
  tone?: string;
  pressed?: boolean;
  onClick?: () => void;
  href?: string;
  title?: string;
  children?: ReactNode;
}) {
  const body = (
    <>
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className={cn("mt-0.5 flex items-center gap-2 text-xl font-semibold tabular-nums", tone)}>{value}</div>
      <div className="truncate text-xs text-faint">{note}</div>
      {children}
    </>
  );
  const className = cn(
    "relative min-w-0 bg-background px-5 py-3.5 text-left",
    (onClick || href) && "transition-colors hover:bg-accent/60 focus-visible:bg-accent focus-visible:outline-none",
    pressed && "bg-accent after:absolute after:inset-x-0 after:bottom-0 after:h-0.5 after:bg-foreground",
  );
  if (onClick) {
    return (
      <button type="button" aria-pressed={pressed} onClick={onClick} title={title} className={className}>
        {body}
      </button>
    );
  }
  if (href) {
    return (
      <Link href={href} title={title} className={className}>
        {body}
      </Link>
    );
  }
  return (
    <div title={title} className={className}>
      {body}
    </div>
  );
}

function clock(iso: string) {
  return new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false });
}

function UsageTile({ usage }: { usage: PlanUsage | null }) {
  const now = useNow(60_000);
  const fiveHour = usage?.fiveHour ?? null;
  const percent = fiveHour && now !== null ? Math.round(currentPercent(fiveHour, now)) : null;
  const note = useAfterHydration(() => {
    if (!usage) return "no reading from a runner yet";
    const parts = [
      fiveHour?.resetsAt && `resets ${clock(fiveHour.resetsAt)}`,
      usage.sevenDay && `week ${Math.round(usage.sevenDay.percent)}%`,
      Date.now() - new Date(usage.readAt).getTime() > STALE_MS && `read ${clock(usage.readAt)}`,
    ];
    return parts.filter(Boolean).join(" · ") || "no 5-hour window on this plan";
  }, "");
  const tone = percent === null ? undefined : percent >= 90 ? "text-destructive" : percent >= 75 ? "text-warning" : undefined;
  return (
    <Tile
      label="5H usage window"
      value={percent === null ? "—" : `${percent}%`}
      note={note}
      tone={tone}
      title="Your Claude plan's rolling 5-hour usage, as /usage shows it; the runner reads it with its machine's Claude login every 5 minutes."
    >
      {percent !== null && (
        <div className="absolute inset-x-0 bottom-0 h-0.5 bg-border">
          <div className={cn("h-full", percent >= 90 ? "bg-destructive" : percent >= 75 ? "bg-warning" : "bg-primary")} style={{ width: `${percent}%` }} />
        </div>
      )}
    </Tile>
  );
}

/**
 * The jobs at a glance, counted from the same cards the board and the list show. On the jobs page,
 * Working and Needs you filter them; elsewhere they lead to where those jobs are.
 */
export function StatsStrip({
  cards,
  jobs,
  machines,
  agentsBySession,
  startOfToday,
  repoLabels,
  filter,
}: {
  cards: readonly BoardCard[];
  /** Every job the page covers, the archived ones too, for what was completed today. */
  jobs: readonly PanelJobRow[];
  machines: readonly MachineRow[];
  agentsBySession: Map<string, AgentRow[]>;
  startOfToday: number;
  repoLabels: ReadonlyMap<string, string> | undefined;
  /** The jobs page's filter; undefined on the pages that have none. */
  filter?: { value: JobFilter | null; onChange: (next: JobFilter | null) => void };
}) {
  const working = cards.filter((c) => matchesFilter(c, "working"));
  const subagents = working
    .flatMap((c) => c.runs.flatMap((r) => agentsBySession.get(r.session_id) ?? []))
    .filter((a) => a.status === "running").length;
  const needsYou = cards.filter((c) => matchesFilter(c, "needs-you"));
  const kinds = INBOX_KINDS.flatMap((kind) => {
    const n = needsYou.filter((c) => c.needsYou === kind).length;
    return n > 0 ? [plural(n, ...KIND_WORDS[kind])] : [];
  });
  const merged = jobs.filter((j) => j.stage === "merged" && (j.stage_at ?? j.updated_at).getTime() >= startOfToday);
  const byRepo = repoLabels
    ? [...repoLabels].flatMap(([repo, name]) => {
        const n = merged.filter((j) => j.repo === repo).length;
        return n > 0 ? [`${name} ${n}`] : [];
      })
    : [];
  const usage = freshestPlanUsage(
    machines.map((m) => {
      const reading = parseHeartbeat(m.heartbeat)?.planUsage;
      return reading === UNKNOWN ? null : reading;
    }),
  );
  const toggle = (next: JobFilter) => filter && (() => filter.onChange(filter.value === next ? null : next));

  return (
    <section className="grid grid-cols-2 gap-px border-b bg-border md:grid-cols-4">
      <Tile
        label="Working"
        value={
          <>
            {working.length > 0 && <StatusDot tone="bg-primary" live />}
            {plural(working.length, "job", "jobs")}
          </>
        }
        note={subagents > 0 ? `${plural(subagents, "subagent", "subagents")} running` : working.length > 0 ? "no subagents running" : "no agent running"}
        tone={working.length > 0 ? "text-primary" : undefined}
        pressed={filter?.value === "working"}
        onClick={toggle("working")}
        href={filter ? undefined : "/"}
        title="Jobs whose agent is working right now"
      />
      <Tile
        label="Needs you"
        value={plural(needsYou.length, "job", "jobs")}
        note={kinds.join(" · ") || "nothing waiting"}
        tone={needsYou.length > 0 ? "text-warning font-bold" : undefined}
        pressed={filter?.value === "needs-you"}
        onClick={toggle("needs-you")}
        href={filter ? undefined : "/inbox"}
        title="Jobs that wait on you to continue: the inbox"
      />
      <UsageTile usage={usage} />
      <Tile
        label="Completed today"
        value={plural(merged.length, "ticket", "tickets")}
        note={byRepo.join(" · ") || "merged since midnight"}
        tone={merged.length > 0 ? "text-success" : undefined}
      />
    </section>
  );
}
