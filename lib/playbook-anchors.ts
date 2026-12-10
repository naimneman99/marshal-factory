import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { checkoutPlaybooks } from "./sandbox";

// playbooks/factory.md patches PStack's bundled playbooks at sentences it quotes. When PStack rewords
// one, the patch silently stops applying; this finds those sentences before a run misses them.

export type AnchorVerb = "Before" | "Replace" | "In" | "After";
/** One change to a bundled playbook: where it applies, by the bundled step's own words. */
export type Anchor = { verb: AnchorVerb; sentence: string };

const CHANGES_HEADING = "## Changes to the bundled playbooks";

/** Every anchor the playbook's changes section quotes, in order. No anchor sentence holds a `"`. */
export function playbookAnchors(playbook: string): Anchor[] {
  const start = playbook.indexOf(`\n${CHANGES_HEADING}\n`);
  if (start < 0) return [];
  const rest = playbook.slice(start + CHANGES_HEADING.length + 2);
  const end = rest.search(/^## /m);
  const section = end < 0 ? rest : rest.slice(0, end);
  return [...section.matchAll(/^- \*\*(Before|Replace|In|After)\*\* "([^"]+)"/gm)].map(([, verb, sentence]) => ({ verb: verb as AnchorVerb, sentence: sentence! }));
}

/** The PStack version the playbook was written against: its frontmatter's `pstack:` key. */
export const writtenAgainst = (playbook: string) => playbook.match(/^---\n[\s\S]*?\n---\n/)?.[0].match(/^pstack: *(\S+)$/m)?.[1] ?? null;

const squash = (text: string) => text.replace(/\s+/g, " ");

/** The anchors none of the bundled playbooks contains, comparing with whitespace collapsed. */
export function missingAnchors(anchors: readonly Anchor[], bundled: string) {
  const text = squash(bundled);
  return anchors.filter((a) => !text.includes(squash(a.sentence)));
}

const settingsSchema = z.object({ enabledPlugins: z.record(z.string(), z.boolean()).optional() }).loose();

/**
 * The enabled PStack's highest installed version and the text of its bundled playbooks, found as the
 * playbook tells the agent to: `pstack@<marketplace>` in `~/.claude/settings.json`, then the plugin cache.
 */
export function installedPstack(home = homedir()): { version: string; bundled: string } | null {
  const settings = join(home, ".claude/settings.json");
  if (!existsSync(settings)) return null;
  let parsed;
  try {
    parsed = settingsSchema.safeParse(JSON.parse(readFileSync(settings, "utf8")));
  } catch {
    return null;
  }
  const id = Object.entries(parsed.data?.enabledPlugins ?? {}).find(([id, on]) => on && id.startsWith("pstack@"))?.[0];
  if (!id) return null;
  const versions = join(home, ".claude/plugins/cache", id.slice("pstack@".length), "pstack");
  if (!existsSync(versions)) return null;
  const version = readdirSync(versions).sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).at(-1);
  if (!version) return null;
  const dir = join(versions, version, "skills/poteto-mode/playbooks");
  if (!existsSync(dir)) return null;
  const bundled = readdirSync(dir)
    .filter((f) => f.endsWith(".md"))
    .map((f) => readFileSync(join(dir, f), "utf8"))
    .join("\n");
  return { version, bundled };
}

export type AnchorReport = { writtenAgainst: string | null; installed: string | null; anchors: number; missing: Anchor[] };

/** The factory playbook's anchors checked against this machine's PStack; none is missing when there is no PStack. */
export function checkPlaybookAnchors(home = homedir(), playbookPath = join(checkoutPlaybooks(), "factory.md")): AnchorReport {
  const playbook = readFileSync(playbookPath, "utf8");
  const anchors = playbookAnchors(playbook);
  const pstack = installedPstack(home);
  return { writtenAgainst: writtenAgainst(playbook), installed: pstack?.version ?? null, anchors: anchors.length, missing: pstack ? missingAnchors(anchors, pstack.bundled) : [] };
}

/** The report as log events: the versions once, then each missing anchor on its own. */
export function anchorEvents(report: AnchorReport): [event: string, detail: Record<string, unknown>][] {
  if (report.installed === null) return [["playbook:no-pstack", { writtenAgainst: report.writtenAgainst }]];
  return [
    ["playbook:pstack", { writtenAgainst: report.writtenAgainst, installed: report.installed, anchors: report.anchors, missing: report.missing.length }],
    ...report.missing.map(({ verb, sentence }): [string, Record<string, unknown>] => ["playbook:anchor-missing", { verb, anchor: sentence, pstack: report.installed }]),
  ];
}
