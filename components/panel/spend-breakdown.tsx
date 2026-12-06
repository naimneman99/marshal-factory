import type { AgentRow, SpendSliceRow } from "@/db/schema";
import { START_STAGE, type Stage } from "@/lib/events";
import { ROLE_TABLE } from "@/lib/routing";
import { LEAD, OTHER, spendBreakdown, type FactoryRole, type Spend } from "@/lib/spend-breakdown";
import { cn } from "@/lib/utils";
import { formatUsd } from "./format";
import { ModelChip } from "./model-chip";
import { STAGE_META } from "./stages";

const stageLabel = (stage: string) => (stage === START_STAGE ? "Start" : (STAGE_META[stage as Stage]?.label ?? stage));

/** A cost, with a mark when some of its tokens have no price and count as $0. */
function Usd({ spend, value, className }: { spend: Spend; value: number; className?: string }) {
  return (
    <td className={cn("px-2 py-1.5 text-right font-mono tabular-nums", className)} title={spend.known ? undefined : "Some tokens have no price and count as $0"}>
      {formatUsd(value)}
      {!spend.known && "*"}
    </td>
  );
}

const roleLabel = (role: FactoryRole) => (role === LEAD ? "Lead" : role === OTHER ? "Other" : ROLE_TABLE[role].label);

const HEAD = "px-2 py-1.5 text-right font-medium whitespace-nowrap";
/** Who stays in view while the costs scroll sideways on a narrow screen. */
const PINNED = "sticky left-0 bg-card";

/** Where the run's spend went: the lead and each subagent by model and effort, then per factory role, then per stage. */
export function SpendBreakdown({ slices, agents }: { slices: readonly SpendSliceRow[]; agents: readonly AgentRow[] }) {
  if (slices.length === 0) {
    return <p className="text-xs text-muted-foreground">No breakdown yet. It fills in from the run&apos;s transcripts as it reports usage.</p>;
  }
  const { rows, roles, stages, total } = spendBreakdown(slices, agents);
  return (
    <div className="flex flex-col gap-3">
      <div className="overflow-x-auto">
        <table className="w-full min-w-[36rem] text-xs">
          <thead className="text-muted-foreground">
            <tr className="border-b">
              <th className={cn(PINNED, "px-2 py-1.5 text-left font-medium")}>Who</th>
              <th className="px-2 py-1.5 text-left font-medium">Model</th>
              <th className="px-2 py-1.5 text-left font-medium">Effort</th>
              <th className={HEAD}>Turns</th>
              <th className={HEAD}>Output</th>
              <th className={HEAD}>Cache read</th>
              <th className={HEAD}>Cache write</th>
              <th className={HEAD}>Total</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.key} className="border-b border-border/50 hover:bg-secondary">
                <td className={cn(PINNED, "max-w-40 truncate px-2 py-1.5")} title={row.who}>
                  {row.who}
                </td>
                <td className="px-2 py-1">
                  <ModelChip model={row.model} />
                </td>
                <td className="px-2 py-1.5 text-muted-foreground">{row.effort || "—"}</td>
                <td className="px-2 py-1.5 text-right font-mono tabular-nums text-muted-foreground">{row.spend.turns}</td>
                <Usd spend={row.spend} value={row.spend.output} className="text-muted-foreground" />
                <Usd spend={row.spend} value={row.spend.cacheRead} className="text-muted-foreground" />
                <Usd spend={row.spend} value={row.spend.cacheWrite} className="text-muted-foreground" />
                <Usd spend={row.spend} value={row.spend.total} />
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr className="font-medium">
              <td className={cn(PINNED, "px-2 py-1.5")}>Total</td>
              <td colSpan={2} />
              <td className="px-2 py-1.5 text-right font-mono tabular-nums">{total.turns}</td>
              <Usd spend={total} value={total.output} />
              <Usd spend={total} value={total.cacheRead} />
              <Usd spend={total} value={total.cacheWrite} />
              <Usd spend={total} value={total.total} />
            </tr>
          </tfoot>
        </table>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[20rem] text-xs">
          <thead className="text-muted-foreground">
            <tr className="border-b">
              <th className="px-2 py-1.5 text-left font-medium" title="The role each subagent's description names; Other when it names none">
                Role
              </th>
              <th className={HEAD}>Turns</th>
              <th className={HEAD}>Total</th>
            </tr>
          </thead>
          <tbody>
            {roles.map((row) => (
              <tr key={row.role} className="border-b border-border/50 last:border-0 hover:bg-secondary">
                <td className="px-2 py-1.5">{roleLabel(row.role)}</td>
                <td className="px-2 py-1.5 text-right font-mono tabular-nums text-muted-foreground">{row.spend.turns}</td>
                <Usd spend={row.spend} value={row.spend.total} />
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[20rem] text-xs">
          <thead className="text-muted-foreground">
            <tr className="border-b">
              <th className="px-2 py-1.5 text-left font-medium">Stage</th>
              <th className={HEAD}>Lead</th>
              <th className={HEAD}>Subagents</th>
              <th className={HEAD}>Total</th>
            </tr>
          </thead>
          <tbody>
            {stages.map((row) => (
              <tr key={row.stage} className="border-b border-border/50 last:border-0 hover:bg-secondary">
                <td className="px-2 py-1.5">{stageLabel(row.stage)}</td>
                <Usd spend={row.lead} value={row.lead.total} />
                <Usd spend={row.subagents} value={row.subagents.total} className="text-muted-foreground" />
                <Usd spend={row.total} value={row.total.total} />
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
