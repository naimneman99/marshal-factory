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
