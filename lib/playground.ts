import { z } from "zod";

// One HTML playground a pr report's assessment may attach, so the owner can try what the agent
// built. The assessment names a file in the job's worktree; the reporter reads it
// (lib/playground-file.ts) and sends it as a playground event ahead of the stage event. Ingest keeps
// the HTML in job_playgrounds, keyed by that stage event. An agent wrote it, so it is untrusted: the
// panel serves it under PLAYGROUND_CSP, a sandbox never with allow-same-origin, so its scripts can't
// read the panel's cookies or call /api.

/** The only hosts a playground may load scripts, styles and fonts from; the playbook and the implementer name the same list. */
export const PLAYGROUND_CDN_HOSTS = ["https://esm.sh", "https://unpkg.com", "https://cdn.jsdelivr.net"] as const;

const cdn = PLAYGROUND_CDN_HOSTS.join(" ");

/**
 * An opaque origin that may run scripts: without allow-same-origin they can't read the panel's cookies
 * or call /api. Code comes inline or from the CDN allowlist, and connect-src 'none' keeps it offline, so
 * a playground can't call a real service. 'unsafe-eval' lets in-browser JSX compilers run.
 */
export const PLAYGROUND_CSP = [
  "sandbox allow-scripts",
  "default-src 'none'",
  `script-src 'unsafe-inline' 'unsafe-eval' ${cdn}`,
  `style-src 'unsafe-inline' ${cdn}`,
  `font-src data: ${cdn}`,
  "img-src data: blob:",
  "connect-src 'none'",
].join("; ");

export const playgroundUrl = (jobKey: string, reportId: string | null) => `/api/jobs/${encodeURIComponent(jobKey)}/playground?v=${encodeURIComponent(reportId ?? "")}`;

/** Before base64. */
export const MAX_PLAYGROUND_BYTES = 2_000_000;
const MAX_DATA_CHARS = Math.ceil(MAX_PLAYGROUND_BYTES / 3) * 4;

export const playgroundRefSchema = z.object({
  file: z.string().min(1).max(200).describe("The playground's HTML file, relative to the worktree root (for example playground/index.html). One self-contained file of at most 2 MB."),
  title: z.string().min(1).max(200).describe("What the playground lets the owner try, in a few words."),
});
export type PlaygroundRef = z.infer<typeof playgroundRefSchema>;

/** What a playground event carries besides the event's own id, session and time. */
export const playgroundShape = {
  jobKey: z.string().min(1),
  /** The pr stage event whose assessment names this playground. */
  stageEventId: z.string().min(1),
  file: playgroundRefSchema.shape.file,
  title: playgroundRefSchema.shape.title,
  /** The HTML's UTF-8 bytes, base64, so the event's size doesn't depend on how JSON escapes the text. */
  data: z.base64().max(MAX_DATA_CHARS),
};

const HTML_EXTENSION = /\.html?$/i;
const HTML_START = /^﻿?\s*(?:<!--[\s\S]*?-->\s*)*<(?:!doctype\s+html|html)[\s>]/i;

/** The HTML as text, or why it isn't an HTML document. */
export function htmlText(file: string, bytes: Uint8Array): { ok: true; html: string } | { ok: false; reason: string } {
  if (!HTML_EXTENSION.test(file)) return { ok: false, reason: `${file} is not an .html file` };
  let html: string;
  try {
    html = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return { ok: false, reason: `${file} is not UTF-8 text` };
  }
  if (html.includes("\0") || !HTML_START.test(html)) return { ok: false, reason: `${file} is not an HTML document; start it with <!doctype html>` };
  return { ok: true, html };
}
