import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { htmlText, MAX_PLAYGROUND_BYTES, type PlaygroundRef } from "./playground";

// The reporter's side of lib/playground.ts: reading the attached file from the job's worktree.

export type ReadPlayground = { ok: true; bytes: Buffer } | { ok: false; reason: string };

/** Reads the attached file from `dir`, the worktree, refusing anything outside it, too large, or not HTML. */
export function readPlayground(file: string, dir = process.cwd()): ReadPlayground {
  let path: string;
  let root: string;
  try {
    root = realpathSync(dir);
    path = realpathSync(isAbsolute(file) ? file : join(dir, file));
  } catch {
    return { ok: false, reason: `${file} does not exist in ${dir}` };
  }
  const rel = relative(root, path);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return { ok: false, reason: `${file} is not inside ${dir}` };
  const stat = statSync(path);
  if (!stat.isFile()) return { ok: false, reason: `${file} is not a file` };
  if (stat.size > MAX_PLAYGROUND_BYTES) return { ok: false, reason: `${file} is ${stat.size} bytes, over the ${MAX_PLAYGROUND_BYTES} limit; inline less or drop large assets` };
  const bytes = readFileSync(path);
  const text = htmlText(file, bytes);
  return text.ok ? { ok: true, bytes } : text;
}

type PlaygroundEventFields = { kind: "playground"; jobKey: string; stageEventId: string; file: string; title: string; data: string };

/**
 * The playground event for one pr report, with an id derived from the stage event, so a retried
 * report stores it once; null when the file can't be read.
 */
export function playgroundEvent(
  ref: PlaygroundRef,
  { jobKey, stageEventId, sessionId, at }: { jobKey: string; stageEventId: string; sessionId: string; at: number },
  dir = process.cwd(),
): (PlaygroundEventFields & { eventId: string; sessionId: string; at: number }) | null {
  const read = readPlayground(ref.file, dir);
  if (!read.ok) return null;
  return { eventId: `playground:${stageEventId}`, sessionId, at, kind: "playground", jobKey, stageEventId, file: ref.file, title: ref.title, data: read.bytes.toString("base64") };
}
