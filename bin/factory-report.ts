import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { STAGES } from "../lib/events";
import { reportStage } from "../lib/report-stage";

// factory-report: reports that this factory run entered a stage, as the report_stage MCP tool does,
// through the same lib/report-stage.ts. It runs outside MCP, so no hook sees it: it posts itself
// under every harness, for the job FACTORY_JOB_KEY names, else the factory branch checked out here.

const USAGE = `Usage: bun <factory root>/bin/factory-report.ts --stage <stage> --summary <text> [options]

Reports that this factory run entered a stage. Prints the reply; exits 0 when the report is
accepted, even if ingest is unreachable (the outbox delivers it later), and 1 when it is refused.

  --stage <stage>         The stage the run just entered: ${STAGES.join(", ")}.
  --summary <text>        One or two sentences on what happened. For failed, the reason.
  --pr-url <url>          Required for stage pr: the pull request URL.
  --question <text>       Required for stage waiting: the concrete question the human must answer.
  --assessment <file|->   Stage pr only: the merge assessment as JSON, from a file or stdin (-).
  -h, --help              Print this help.
`;

const options = {
  stage: { type: "string" },
  summary: { type: "string" },
  "pr-url": { type: "string" },
  question: { type: "string" },
  assessment: { type: "string" },
  help: { type: "boolean", short: "h" },
} as const;

function readAssessment(source: string): unknown {
  const text = readFileSync(source === "-" ? 0 : source, "utf8");
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`assessment: ${source === "-" ? "stdin" : source} is not JSON`);
  }
}

async function main() {
  const { values } = parseArgs({ options, strict: true, allowPositionals: false });
  if (values.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  const report = {
    stage: values.stage,
    summary: values.summary,
    prUrl: values["pr-url"],
    question: values.question,
    assessment: values.assessment === undefined ? undefined : readAssessment(values.assessment),
  };
  const reply = await reportStage(report, { env: process.env, cwd: process.cwd(), posts: true, opening: true });
  process.stdout.write(`${reply.text}\n`);
  return reply.ok ? 0 : 1;
}

process.exit(
  await main().catch((error: unknown) => {
    process.stdout.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }),
);
