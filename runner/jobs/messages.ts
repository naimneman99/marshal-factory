import { ownerNoteSection } from "../../lib/inbox";
import { routingSection, type Routing } from "../../lib/routing";
import { sourceFor } from "../../lib/sources";
import type { Job, JobSource } from "../../lib/sources/types";

// The text a job's thread gets at launch, and the source's private images saved next to it.

export function launchMessage(job: Job, routing: Routing) {
  const source = sourceFor(job.source);
  const ownerNote = ownerNoteSection(job);
  const closing = source.closingReference?.(job);
  return [
    `Work ${source.describe(job)}: ${job.title}`,
    job.url,
    "",
    "This is an unattended marshal-factory run. Follow the factory playbook named under Factory playbook at the end of this message. Report every stage with the report_stage tool, never ask in this thread, never merge yourself: end with a merge assessment and the factory decides. Before you report pr, run factory-verify on the commit you pushed (the report_stage reply for verifying names the command); the factory merges only a head whose checks passed there.",
    ...(closing ? ["", `Start the pull request body with the line \`${closing}\`, so merging the pull request closes the issue.`] : []),
    "",
    "## Issue",
    "",
    job.description?.trim() || "(The issue has no description.)",
    ...(job.previous_failure
      ? [
          "",
          `This is attempt ${job.attempt}. The previous attempt failed: ${job.previous_failure} Start fresh from main on this branch.`,
        ]
      : []),
    ...(ownerNote ? ["", ownerNote] : []),
    ...(job.resume_context
      ? [
          "",
          "An earlier run on this branch stopped with a question, and the reporter answered it. Treat the answer as the spec.",
          "",
          job.resume_context,
        ]
      : []),
    "",
    routingSection(routing),
  ].join("\n");
}

/**
 * The text a thread gets, with the source's private images saved on this machine and listed. A
 * failure here keeps the original text: the agent can still work, and a launch is never blocked.
 */
export async function withLocalImages(source: JobSource, key: string, text: string) {
  try {
    return (await sourceFor(source).localizeImages?.({ key }, text)) ?? text;
  } catch (error) {
    console.log(JSON.stringify({ at: new Date().toISOString(), event: "images:error", key, error: error instanceof Error ? error.message : String(error) }));
    return text;
  }
}
