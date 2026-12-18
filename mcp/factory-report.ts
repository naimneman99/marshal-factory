import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { stageReportShape } from "../lib/events";
import { REPORT_SERVER, REPORT_TOOL } from "../lib/factory";
import { mcpPosts } from "../lib/report-identity";
import { reportStage } from "../lib/report-stage";

// The MCP adapter over lib/report-stage.ts, which bin/factory-report.ts also wraps. Under Claude Code
// the PostToolUse hook (hooks/report.ts), which knows the session id, turns the accepted call into
// the stage event, so the tool only validates. Under any other harness the tool posts it itself.
const server = new McpServer({ name: REPORT_SERVER, version: "0.1.0" });
let started = false;

server.registerTool(
  REPORT_TOOL,
  {
    title: "Report factory stage",
    description:
      "Report that this factory run entered a stage. Call it at every stage transition. " +
      "Stage pr needs prUrl and should carry your merge assessment: recommend merge when you are confident you built what the issue asked for and that it works, " +
      "and handover only when you are not, with confidence.reason saying why. " +
      "Pass assessment.review with the reviewer's verdict quoted verbatim and the number of review rounds. " +
      "When the change shows on a page, attach assessment.screenshots: the files the playwright server saved, each with a caption. " +
      "To let the owner try the change, attach assessment.playground: { file, title }, one self-contained HTML file in this worktree under 2 MB. " +
      "Stage waiting needs a concrete question; " +
      "stage failed puts the reason in summary.",
    inputSchema: stageReportShape,
  },
  async (input) => {
    const reply = await reportStage(input, { env: process.env, cwd: process.cwd(), posts: mcpPosts(process.env), opening: !started });
    if (!reply.ok) return { isError: true, content: [{ type: "text", text: reply.text }] };
    started ||= reply.opened;
    return { content: [{ type: "text", text: reply.text }] };
  },
);

await server.connect(new StdioServerTransport());
