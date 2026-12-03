import { createHash } from "node:crypto";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

// A source's private images, which the agent cannot fetch, saved on this machine and listed in the
// text it gets. Each source says which links are its images and how to fetch one.

const IMAGE_TYPES: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" };
const MAX_IMAGES = 10;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

export const ATTACHMENTS_DIR = join(/* turbopackIgnore: true */ homedir(), ".cache/marshal-factory/attachments");

export type ImageHost = {
  /** Markdown images on the source's host, global, with the alt text and the URL as groups 1 and 2. */
  pattern: RegExp;
  /** The source's name, as a failed download names it. */
  name: string;
  fetch: (url: string) => Promise<Response>;
};

/**
 * Downloads the images `host` matches in text into `dir` and points the text at the files, with a
 * list the agent is told to open first. A file already downloaded is reused, so a relaunch costs
 * nothing. An image that cannot be fetched keeps its link and a note; it never blocks the launch.
 */
export async function localizeImages(text: string, dir: string, host: ImageHost) {
  const urls = [...new Set([...text.matchAll(host.pattern)].map((m) => m[2]!))].slice(0, MAX_IMAGES);
  if (urls.length === 0) return text;
  // Only the runner downloads images; the panel bundles this file but never writes here.
  await mkdir(/* turbopackIgnore: true */ dir, { recursive: true });
  const existing = await readdir(/* turbopackIgnore: true */ dir);
  const saved = new Map<string, string>();
  const failed = new Map<string, string>();
  for (const url of urls) {
    const name = createHash("sha256").update(url).digest("hex").slice(0, 16);
    const have = existing.find((f) => f.startsWith(`${name}.`));
    if (have) {
      saved.set(url, join(/* turbopackIgnore: true */ dir, have));
      continue;
    }
    try {
      const res = await host.fetch(url);
      const ext = IMAGE_TYPES[(res.headers.get("content-type") ?? "").split(";")[0]!.trim()];
      if (!res.ok) throw new Error(`${host.name} answered ${res.status}`);
      if (!ext) throw new Error("not a PNG, JPEG, WebP or GIF image");
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes.byteLength > MAX_IMAGE_BYTES) throw new Error("larger than 10 MB");
      const path = join(/* turbopackIgnore: true */ dir, `${name}.${ext}`);
      await writeFile(path, bytes);
      saved.set(url, path);
    } catch (error) {
      failed.set(url, error instanceof Error ? error.message : String(error));
    }
  }
  const rewritten = text.replace(host.pattern, (whole, _alt: string, url: string) => {
    const path = saved.get(url);
    if (path) return `[image: ${path}]`;
    const reason = failed.get(url);
    return reason ? `${whole} (the factory could not download this image: ${reason})` : whole;
  });
  if (saved.size === 0) return rewritten;
  return [
    rewritten,
    "",
    "## Images",
    "",
    `This text refers to ${saved.size === 1 ? "an image" : `${saved.size} images`}, saved on this machine. Open each one with the Read tool before you start; they are part of the spec.`,
    "",
    ...[...new Set(saved.values())].map((path) => `- ${path}`),
  ].join("\n");
}
