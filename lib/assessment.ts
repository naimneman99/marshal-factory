import { z } from "zod";
import { playgroundRefSchema, type PlaygroundRef } from "./playground";
import { screenshotsInputSchema, type ScreenshotRef } from "./screenshots";

// The agent's merge assessment, sent with stage pr. The agent recommends merge when it is confident
// it built what the issue asked for and that it works, and handover only when it isn't. The
// factory weighs that against its own hard limits (lib/merge-decision.ts); the agent never merges.

const REASON_MAX = 1000;

const confidenceSchema = z.object({
  confident: z.boolean().describe("True when you are confident you built what the issue asked for and that it works."),
  reason: z
    .string()
    .min(1)
    .max(REASON_MAX)
    .optional()
    .describe("Required when not confident: why, in one or two sentences, so the owner knows what to check."),
});

const reviewSchema = z.object({
  verdict: z.string().min(1).max(1000).describe("The reviewer's verdict, quoted verbatim: its pass or findings line and any findings still open."),
  rounds: z.number().int().min(1).max(2).describe("How many review rounds ran: 1, or 2 when a fix round needed a second review."),
});

const fields = {
  recommendation: z.enum(["merge", "handover"]).describe("merge when you are confident; handover only when you are not."),
  interpretation: z.string().min(1).max(2000).describe("How you read the issue: what you built and why."),
  assumptions: z.array(z.string().min(1).max(500)).max(12).describe("Every assumption you filled a gap in the issue with."),
  notes: z.string().min(1).max(2000).optional().describe("Anything else the owner should know."),
  review: reviewSchema.optional().describe("The review gate before the PR: the reviewer's verdict quoted verbatim and the number of rounds."),
  screenshots: screenshotsInputSchema
    .optional()
    .describe("Browser screenshots of every page or screen you changed, as the playwright server saved them, each with a caption. Required when the change shows on a page."),
  playground: playgroundRefSchema
    .optional()
    .describe("One self-contained HTML page in the worktree the owner can open to try what you built. It runs sandboxed, with no access to the panel."),
};

/** What report_stage takes. */
export const assessmentInputSchema = z
  .object({ ...fields, confidence: confidenceSchema.describe("Required: whether you are confident in what you built, and if not, why.") })
  .refine((a) => a.confidence.confident || a.confidence.reason, { message: "say why you aren't confident in confidence.reason", path: ["confidence", "reason"] })
  .refine((a) => a.confidence.confident === (a.recommendation === "merge"), {
    message: "recommend merge when confident and handover when not",
    path: ["recommendation"],
  });
export type AssessmentInput = z.infer<typeof assessmentInputSchema>;

export type MergeAssessment = {
  recommendation: "merge" | "handover";
  interpretation: string;
  assumptions: string[];
  confidence: { confident: boolean; reason?: string };
  notes?: string;
  review?: { verdict: string; rounds: number };
  screenshots?: ScreenshotRef[];
  playground?: PlaygroundRef;
};

/** A validated report as the job stores it. */
export function normalizeAssessment(a: AssessmentInput): MergeAssessment {
  return {
    recommendation: a.recommendation,
    interpretation: a.interpretation,
    assumptions: a.assumptions,
    confidence: a.confidence,
    ...(a.notes && { notes: a.notes }),
    ...(a.review && { review: a.review }),
    ...(a.screenshots?.length && { screenshots: a.screenshots }),
    ...(a.playground && { playground: a.playground }),
  };
}

/**
 * An assessment as stored, in a job row or a pr event. One without confidence was reported as six
 * checks, which are no longer read: its recommendation stands for confidence, so the panel shows it
 * and the merge decision weighs it.
 */
export const storedAssessmentSchema = z.object({ ...fields, confidence: confidenceSchema.optional() });
const UNSTATED = "Reported in an older shape that gave no reason.";

/** A stored assessment, or null when it isn't one. Never throws. */
export function parseAssessment(value: unknown): MergeAssessment | null {
  const parsed = storedAssessmentSchema.safeParse(value);
  if (!parsed.success) return null;
  const { confidence, ...a } = parsed.data;
  const confident = a.recommendation === "merge";
  return normalizeAssessment({ ...a, confidence: confidence ?? (confident ? { confident } : { confident, reason: UNSTATED }) });
}
