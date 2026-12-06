import { z } from "zod";

// A harness is one T3 provider instance: the agent CLI a factory thread runs on, and the models it offers.

export const DEFAULT_PROVIDER = "claudeAgent";
export const DEFAULT_MODEL = "claude-opus-5-5";

export const harnessSchema = z.object({
  /** The provider instance id, which `t3 thread start --provider` takes. */
  id: z.string(),
  driver: z.string(),
  name: z.string(),
  enabled: z.boolean(),
  models: z.array(z.object({ slug: z.string(), name: z.string() })),
});
export type Harness = z.infer<typeof harnessSchema>;

/** The reasoning efforts `t3 thread start --option effort=<level>` takes. */
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export const effortSchema = z.enum(EFFORTS);
export type Effort = z.infer<typeof effortSchema>;
export const EFFORT_LABELS: Record<Effort, string> = { low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max" };

/** Drivers whose threads take a reasoning effort. T3's model manifest lists no per-model options, so this is Claude Code alone. */
export const EFFORT_DRIVERS: readonly string[] = ["claudeAgent"];

export const supportsEffort = (driver: string) => EFFORT_DRIVERS.includes(driver);

/** An effort as a field to spread into a harness choice: none when unset, so a choice without one has no `effort` key. */
export const effortOf = (effort: Effort | null | undefined): { effort?: Effort } => (effort ? { effort } : {});

/** Drivers whose sessions run the factory's hooks and MCP reporter, so stages and cost work. */
export const TRACKED_DRIVERS: readonly string[] = ["claudeAgent"];

/** Drivers without hooks whose factory-report MCP server posts their stages, questions, PRs and assessments; the runner reads their cost from their session logs (lib/codex-usage.ts). */
export const STAGE_REPORTING_DRIVERS: readonly string[] = ["codex"];

/** `full` reports usage through hooks; `stages` reports stages and has a cost once the runner read it; `none` reports neither. */
export type Tracking = "full" | "stages" | "none";

export const isTracked = (providerOrDriver: string) => TRACKED_DRIVERS.includes(providerOrDriver);

export const trackingOf = (providerOrDriver: string): Tracking =>
  isTracked(providerOrDriver) ? "full" : STAGE_REPORTING_DRIVERS.includes(providerOrDriver) ? "stages" : "none";

const DRIVER_LABELS: Record<string, string> = {
  claudeAgent: "Claude Code",
  codex: "Codex",
  cursor: "Cursor",
  antigravity: "Antigravity",
};

export const harnessLabel = (id: string, driver?: string, displayName?: string | null) =>
  displayName || DRIVER_LABELS[driver ?? id] || DRIVER_LABELS[id] || id;
