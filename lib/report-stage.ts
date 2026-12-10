import { createHash } from "node:crypto";
import { join } from "node:path";
import { stageReportSchema, type FactoryEvent, type StageReport } from "./events";
import { reportEvents } from "./outbox";
import { mcpIdentity, type McpIdentity } from "./report-identity";
import { screenshotEvents, unreadable } from "./screenshot-files";

// The one stage reporter: bin/factory-report.ts and the factory-report MCP server are adapters over
// reportStage. It validates a report, builds its events and posts them through the outbox for the
// job its env or its branch names.

const FLUSH_BUDGET_MS = 3000;
/** This checkout's factory-verify, which the playbook runs on the commit it pushes. */
const VERIFY_COMMAND = `bun ${join(import.meta.dirname, "..", "hooks/verify.ts")}`;
const VERIFY_HINT = `Prove the pushed commit with \`${VERIFY_COMMAND}\` (factory-verify) in the worktree; the factory merges only a head whose checks passed there.`;
const VERIFY_STAGES = new Set<StageReport["stage"]>(["verifying", "pr"]);

/**
 * The stage event and its screenshots, opened by a session_start when `opening`. The ids depend only
 * on the session, the time and the report, so the tool and the executable can't fork one report.
 */
export function stageEvents(identity: McpIdentity, report: StageReport, at: number, opening: boolean, cwd: string): FactoryEvent[] {
  const { jobKey, branch, sessionId, repo } = identity;
  const stage: FactoryEvent = {
    eventId: createHash("sha256").update(`mcp\n${sessionId}\n${at}\n${JSON.stringify(report)}`).digest("hex"),
    sessionId,
    at,
    kind: "stage",
    ...report,
    jobKey,
    branch,
  };
  // The images go first, so the panel never shows an assessment whose screenshots haven't arrived.
  const images = screenshotEvents(report.assessment?.screenshots ?? [], { jobKey, stageEventId: stage.eventId, sessionId, at });
  if (!opening) return [...images, stage];
  // Opens the run and links it to the job; the same id from a restarted reporter is stored once.
  return [{ eventId: `mcp-start:${sessionId}`, sessionId, at, kind: "session_start", cwd, branch, repo }, ...images, stage];
}

type Posted = { text: string; opened: boolean };

async function post(report: StageReport, env: Readonly<Record<string, string | undefined>>, cwd: string, opening: boolean): Promise<Posted> {
  const identity = mcpIdentity(env, cwd);
  if (!identity) return { text: `Stage ${report.stage} is valid, but this session is on no factory branch, so nothing was reported.`, opened: false };
  const flushed = await reportEvents(stageEvents(identity, report, Date.now(), opening, cwd), FLUSH_BUDGET_MS);
  if (!flushed) return { text: `Stage ${report.stage} is valid, but this machine has no factory ingest config, so nothing was reported.`, opened: false };
  const text = flushed.error ? `Recorded stage ${report.stage}; ingest did not answer, so it is queued and will be delivered later.` : `Recorded stage ${report.stage}.`;
  return { text, opened: true };
}

export type StageReply =
  | { ok: false; text: string }
  /** `opened`: the run's session_start is now queued, so later reports from this process may skip it. */
  | { ok: true; text: string; opened: boolean };

export type ReportOptions = {
  env: Readonly<Record<string, string | undefined>>;
  cwd: string;
  /** False where a hook records the accepted report instead (the MCP server under Claude Code). */
  posts: boolean;
  /** Send the run's session_start with this report. */
  opening: boolean;
};

/** Validates a report and, when `posts`, sends its events. Only an invalid report is refused. */
export async function reportStage(input: unknown, { env, cwd, posts, opening }: ReportOptions): Promise<StageReply> {
  const parsed = stageReportSchema.safeParse(input);
  if (!parsed.success) return { ok: false, text: parsed.error.issues.map((i) => (i.path.length ? `${i.path.join(".")}: ${i.message}` : i.message)).join("; ") };
  const report = parsed.data;
  // Checked even where a hook posts: it reads the same files once the call succeeds.
  const missing = unreadable(report.assessment?.screenshots ?? []);
  if (missing.length > 0) return { ok: false, text: `Can't attach the screenshots: ${missing.join("; ")}.` };
  // A reporting failure must never fail the call; the outbox keeps whatever was queued.
  const { text, opened } = posts
    ? await post(report, env, cwd, opening).catch((error: unknown) => ({
        text: `Stage ${report.stage} is valid, but reporting it failed: ${error instanceof Error ? error.message : String(error)}`,
        opened: false,
      }))
    : { text: `Recorded stage ${report.stage}.`, opened: false };
  return { ok: true, text: VERIFY_STAGES.has(report.stage) ? `${text} ${VERIFY_HINT}` : text, opened };
}
