import { z } from "zod";

// The Claude plan's rolling usage windows, as Claude Code's /usage shows them. Each runner reads them
// with its machine's Claude login (runner/plan-usage.ts) and sends them with its heartbeat; the
// panel shows the freshest reading.

export const usageWindowSchema = z.object({
  /** Percent of the window used, 0 to 100. */
  percent: z.number().nonnegative(),
  resetsAt: z.string().nullable(),
});
export type UsageWindow = z.infer<typeof usageWindowSchema>;

export const planUsageSchema = z.object({
  fiveHour: usageWindowSchema.nullable(),
  sevenDay: usageWindowSchema.nullable(),
  readAt: z.string(),
});
export type PlanUsage = z.infer<typeof planUsageSchema>;

const responseWindow = z
  .object({ utilization: z.number().nullable(), resets_at: z.string().nullable() })
  .nullish()
  .transform((w): UsageWindow | null => (w && w.utilization !== null ? { percent: Math.min(w.utilization, 100), resetsAt: w.resets_at } : null));

/** What the usage endpoint answers, down to the two windows the panel shows; throws on any other shape. */
export function parseUsageResponse(body: unknown, readAt: Date): PlanUsage {
  const { five_hour, seven_day } = z.object({ five_hour: responseWindow, seven_day: responseWindow }).parse(body);
  return { fiveHour: five_hour, sevenDay: seven_day, readAt: readAt.toISOString() };
}

/** A window whose reset time has passed starts again from nothing. */
export const currentPercent = (window: UsageWindow, now: number) =>
  window.resetsAt && new Date(window.resetsAt).getTime() <= now ? 0 : window.percent;

/** The newest reading any machine sent; null when none has one. */
export function freshestPlanUsage(readings: readonly (PlanUsage | null | undefined)[]): PlanUsage | null {
  return readings.reduce<PlanUsage | null>((best, r) => (r && (!best || r.readAt > best.readAt) ? r : best), null);
}
