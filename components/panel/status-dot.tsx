import type { InboxKind } from "@/lib/inbox";
import { cn } from "@/lib/utils";

/** Failures are red, backlog issues take the inbox's green and blue, and everything else the owner has to act on is amber. */
export const ATTENTION: Record<InboxKind, { dot: string; text: string; ring: string; edge: string }> = {
  question: { dot: "bg-warning", text: "text-warning", ring: "ring-warning/35", edge: "bg-warning" },
  handover: { dot: "bg-warning", text: "text-warning", ring: "ring-warning/35", edge: "bg-warning" },
  brief: { dot: "bg-warning", text: "text-warning", ring: "ring-warning/35", edge: "bg-warning" },
  stop_unconfirmed: { dot: "bg-warning", text: "text-warning", ring: "ring-warning/35", edge: "bg-warning" },
  revert_failed: { dot: "bg-destructive", text: "text-destructive", ring: "ring-destructive/35", edge: "bg-destructive" },
  failed: { dot: "bg-destructive", text: "text-destructive", ring: "ring-destructive/35", edge: "bg-destructive" },
  // Backlog issues the owner can move, in the inbox's colors for them.
  ready: { dot: "bg-success", text: "text-success", ring: "ring-success/35", edge: "bg-success" },
  needs_you: { dot: "bg-info", text: "text-info", ring: "ring-info/35", edge: "bg-info" },
};

/**
 * A status dot that says at a glance whether to look: a live one breathes, one waiting on the owner
 * takes the attention color and a heavy ring. `tone` is the dot's color otherwise.
 */
export function StatusDot({
  tone,
  live = false,
  needsYou = null,
  label,
  className,
}: {
  tone: string;
  live?: boolean;
  needsYou?: InboxKind | null;
  label?: string;
  className?: string;
}) {
  return (
    <span
      title={label}
      className={cn(
        "relative inline-block size-2 shrink-0 rounded-full",
        needsYou ? cn(ATTENTION[needsYou].dot, "ring-[3px]", ATTENTION[needsYou].ring) : tone,
        live && "motion-safe:animate-breathe",
        className,
      )}
    >
      {live && <span aria-hidden className="absolute inset-0 rounded-full bg-inherit motion-safe:animate-breathe-halo" />}
      {label && <span className="sr-only">{label}</span>}
    </span>
  );
}

/** How many of a stage's jobs wait on the owner, beside its name; nothing when none do. */
export function NeedsYouCount({ count, className }: { count: number; className?: string }) {
  if (count === 0) return null;
  return (
    <span className={cn("rounded-full bg-warning/15 px-1.5 text-xs font-semibold text-warning tabular-nums", className)}>
      {count} need{count === 1 ? "s" : ""} you
    </span>
  );
}
