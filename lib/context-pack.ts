// An issue's context pack: the template sections an issue body carries (docs/context-pack.md).
// Pure, so the claim, the launch message, the inbox and the regressions share one reading.

export const PACK_SECTIONS = ["Goal", "Acceptance", "Files", "Invariants", "Pitfalls", "Verify", "Stages", "Evidence"] as const;
export type PackSection = (typeof PACK_SECTIONS)[number];

/** The sections a repo that requires a brief holds an issue for. */
export const REQUIRED_SECTIONS = ["Goal", "Acceptance", "Files", "Verify"] as const satisfies readonly PackSection[];

/** The text before the first pack heading, and each section's body as written; an empty body is absent. */
export type ContextPack = { preamble: string; sections: Partial<Record<PackSection, string>> };

const HEADING = /^ {0,3}#{1,6}(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;

/** The section a heading line opens, or null when it is not a pack heading. */
function sectionOf(line: string): PackSection | null {
  const text = HEADING.exec(line)?.[1]?.trim().replace(/:$/, "").trim().toLowerCase();
  return text ? (PACK_SECTIONS.find((s) => s.toLowerCase() === text) ?? null) : null;
}

/** Drops leading and trailing blank lines and keeps everything between them as it is. */
const trimBlankLines = (lines: readonly string[]) => {
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start]!.trim() === "") start++;
  while (end > start && lines[end - 1]!.trim() === "") end--;
  return lines.slice(start, end).join("\n");
};

/**
 * Reads the pack out of an issue body. A section starts at a heading of any level whose text,
 * ignoring case and a trailing colon, names it, outside fenced code; it runs to the next pack
 * heading, so other headings stay in its body. A repeated section appends to the first. Null when
 * the body has no pack heading: a legacy issue.
 */
export function parseContextPack(text: string | null): ContextPack | null {
  if (!text) return null;
  const preamble: string[] = [];
  const bodies = new Map<PackSection, string[][]>();
  let current: string[] = preamble;
  let fence: string | null = null;
  for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
    const marker = FENCE.exec(line)?.[1];
    if (fence) {
      if (marker && marker[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) fence = null;
    } else if (marker) {
      fence = marker;
    } else {
      const section = sectionOf(line);
      if (section) {
        current = [];
        bodies.set(section, [...(bodies.get(section) ?? []), current]);
        continue;
      }
    }
    current.push(line);
  }
  if (bodies.size === 0) return null;
  const sections: ContextPack["sections"] = {};
  for (const section of PACK_SECTIONS) {
    const body = (bodies.get(section) ?? []).map(trimBlankLines).filter(Boolean).join("\n\n");
    if (body) sections[section] = body;
  }
  return { preamble: trimBlankLines(preamble), sections };
}

/** The required sections the pack lacks; all of them when there is no pack. */
export const missingSections = (pack: ContextPack | null): PackSection[] => REQUIRED_SECTIONS.filter((s) => !pack?.sections[s]);

/** What holds an issue back: its missing required sections while its repo requires a brief, else null. A legacy issue is never held while the setting is off. */
export function briefMissing(description: string | null, requireBrief: boolean): PackSection[] | null {
  if (!requireBrief) return null;
  const missing = missingSections(parseContextPack(description));
  return missing.length > 0 ? missing : null;
}

/**
 * The repo paths a pack's Files section names, one per list line, as `path:line — what changes`
 * writes them (backticks and the `:line` suffix dropped). Empty for a legacy issue.
 */
export function packPaths(description: string | null): Set<string> {
  const files = parseContextPack(description)?.sections.Files ?? "";
  const paths = new Set<string>();
  for (const line of files.split("\n")) {
    const token = /^\s*(?:[-*+]|\d+[.)])?\s*`?([^\s`]+)/.exec(line)?.[1]?.replace(/[:#].*$/, "").replace(/^\.\//, "");
    if (token && /[./]/.test(token) && !/^https?$/.test(token)) paths.add(token);
  }
  return paths;
}

type PathJob = { key: string; repo: string; description: string | null };

/**
 * The queued jobs to hold back this pass because their pack names a file a job of the same repo is
 * still building, or one that a queued job ahead of it in order launches with. Two branches cut
 * from the same main that edit the same file conflict when the first merges, and the conflict
 * costs a woken lead and a fresh implementer; waiting for the first to reach its PR costs neither.
 */
export function overlapHolds(queued: readonly PathJob[], building: readonly PathJob[]): { key: string; with: string; paths: string[] }[] {
  const claimed = building.map((job) => ({ ...job, paths: packPaths(job.description) }));
  const held: { key: string; with: string; paths: string[] }[] = [];
  for (const job of queued) {
    const paths = packPaths(job.description);
    const hit = claimed.find((other) => other.repo === job.repo && [...paths].some((p) => other.paths.has(p)));
    if (hit) held.push({ key: job.key, with: hit.key, paths: [...paths].filter((p) => hit.paths.has(p)) });
    else claimed.push({ ...job, paths });
  }
  return held;
}
