import { z } from "zod";
import { assessmentInputSchema, storedAssessmentSchema } from "./assessment";
import { evidenceShape } from "./evidence";
import { playgroundShape } from "./playground";
import { screenshotShape } from "./screenshots";

export const usageSchema = z.object({
  input: z.number().nonnegative(),
  output: z.number().nonnegative(),
  cacheRead: z.number().nonnegative(),
  cacheWrite: z.number().nonnegative(),
  /** The part of cacheWrite written with the 1-hour TTL, which costs more than the 5-minute one. */
  cacheWrite1h: z.number().nonnegative().default(0),
  model: z.string(),
});
export type Usage = z.infer<typeof usageSchema>;

/**
 * One transcript's tokens in one bucket: the run's stage when the message was sent, its model and
 * its effort ("" when the transcript does not say). Cumulative, like Usage, so a later reading
 * only ever raises it.
 */
export const spendSliceSchema = z.object({
  stage: z.string().min(1),
  model: z.string().min(1),
  effort: z.string(),
  turns: z.number().int().nonnegative(),
  input: z.number().nonnegative(),
  output: z.number().nonnegative(),
  cacheRead: z.number().nonnegative(),
  cacheWrite: z.number().nonnegative(),
  cacheWrite1h: z.number().nonnegative(),
});
export type SpendSlice = z.infer<typeof spendSliceSchema>;
const slices = z.array(spendSliceSchema).max(500).optional();

export const STAGES = [
  "queued",
  "triage",
  "investigating",
  "implementing",
  "verifying",
  "pr",
  "waiting",
  "merged",
  "failed",
] as const;
export const stageSchema = z.enum(STAGES);
export type Stage = z.infer<typeof stageSchema>;

/** The stage spend slices bill a run's messages to before its first report. */
export const START_STAGE = "start";

/** What a factory thread passes to `report_stage`; the hook re-parses the same shape from tool_input. */
export const stageReportShape = {
  stage: stageSchema.describe("The stage the run just entered."),
  summary: z
    .string()
    .min(1)
    .max(500)
    .describe("One or two sentences on what happened. For failed, the reason."),
  prUrl: z.url().optional().describe("Required for stage pr: the pull request URL."),
  question: z
    .string()
    .min(1)
    .max(2000)
    .optional()
    .describe("Required for stage waiting: the concrete question the human must answer."),
  assessment: assessmentInputSchema.optional().describe("Stage pr only: your merge assessment, as the factory playbook describes."),
};
export const stageReportSchema = z
  .object(stageReportShape)
  .refine((r) => r.stage !== "pr" || r.prUrl, { message: "stage pr needs prUrl", path: ["prUrl"] })
  .refine((r) => r.stage === "pr" || !r.assessment, { message: "only stage pr takes an assessment", path: ["assessment"] })
  .refine((r) => r.stage !== "waiting" || r.question, {
    message: "stage waiting needs question",
    path: ["question"],
  });
export type StageReport = z.infer<typeof stageReportSchema>;

const base = {
  eventId: z.string().min(1),
  sessionId: z.string().min(1),
  at: z.number().int().nonnegative(),
  /** The main session transcript; recorded so usage can be rebuilt when no Stop hook ever fires. */
  transcriptPath: z.string().optional(),
};

const otherEvents = [
  z.object({
    ...base,
    kind: z.literal("session_start"),
    cwd: z.string(),
    branch: z.string().optional(),
    repo: z.string().optional(),
    source: z.enum(["startup", "resume", "compact"]).optional(),
    t3ThreadId: z.string().optional(),
    title: z.string().optional(),
    model: z.string().optional(),
  }),
  z.object({
    ...base,
    kind: z.literal("agent_start"),
    toolUseId: z.string().min(1),
    subagentType: z.string(),
    description: z.string(),
    model: z.string().optional(),
    effort: z.string().optional(),
    parentAgentId: z.string().optional(),
  }),
  z.object({
    ...base,
    kind: z.literal("agent_launched"),
    toolUseId: z.string().min(1),
    agentId: z.string().min(1),
  }),
  z.object({
    ...base,
    kind: z.literal("agent_stop"),
    agentId: z.string().min(1),
    status: z.enum(["completed", "failed"]),
    usage: usageSchema,
    slices,
    model: z.string().optional(),
  }),
  z.object({
    ...base,
    kind: z.literal("turn_stop"),
    usage: usageSchema,
    slices,
    lastMessage: z.string().max(500).optional(),
  }),
  z.object({
    ...base,
    // A mid-turn snapshot of the main session's usage, so spend is known before the turn ends.
    kind: z.literal("usage"),
    usage: usageSchema,
    slices,
    /** Subagents of the session with their usage so far, so running ones count before SubagentStop. */
    agents: z
      .array(
        z.object({
          agentId: z.string().min(1),
          toolUseId: z.string().optional(),
          effort: z.string().optional(),
          usage: usageSchema,
          slices,
        }),
      )
      .optional(),
  }),
  z.object({
    ...base,
    kind: z.literal("session_end"),
    reason: z.string().optional(),
  }),
  z.object({
    ...base,
    // The checks run at one commit, by factory-verify or by the runner; see lib/evidence.ts.
    kind: z.literal("evidence"),
    ...evidenceShape,
  }),
  z.object({
    ...base,
    // One image a pr report's assessment attached; see lib/screenshots.ts.
    kind: z.literal("screenshot"),
    ...screenshotShape,
  }),
  z.object({
    ...base,
    // The HTML playground a pr report's assessment attached; see lib/playground.ts.
    kind: z.literal("playground"),
    ...playgroundShape,
  }),
] as const;

const stageEvent = <A extends z.ZodType>(assessment: A) =>
  z.object({
    ...base,
    kind: z.literal("stage"),
    ...stageReportShape,
    assessment,
    jobKey: z.string().optional(),
    issueKey: z.undefined({ error: "issueKey was renamed to jobKey" }).optional(),
    /** The branch the reporting thread was on; absent on events the runner posts itself. */
    branch: z.string().optional(),
    /** Set by the runner when a human answered a waiting question and the run resumes. */
    answer: z.string().max(4000).optional(),
  });

/** What ingest takes: a pr event's assessment must be in the shape report_stage asks for today. */
export const eventSchema = z.discriminatedUnion("kind", [...otherEvents, stageEvent(assessmentInputSchema.optional())]);
export type FactoryEvent = z.infer<typeof eventSchema>;
export type EventKind = FactoryEvent["kind"];

/** A stored event as the panel reads it, which takes a pr assessment in any shape ever stored. */
export const storedEventSchema = z.discriminatedUnion("kind", [...otherEvents, stageEvent(storedAssessmentSchema.optional())]);
export type StoredEvent = z.infer<typeof storedEventSchema>;

export const MAX_BATCH = 100;

export const ingestBodySchema = z
  .union([eventSchema, z.array(eventSchema).min(1).max(MAX_BATCH)])
  .transform((body) => (Array.isArray(body) ? body : [body]));
