import { lstatSync, mkdirSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

// Every machine, and every sandbox, exposes its live factory checkout at the same place under the
// user's home. A target repo's committed wiring names that place, so it works for whoever runs it.

const STABLE = ".local/share/marshal-factory";

/** What committed wiring names: a shell expands ${HOME} in a hook command, and Claude Code in .mcp.json. */
export const COMMITTED_ROOT = `\${HOME}/${STABLE}`;

export const stableRoot = (home = homedir()) => join(home, STABLE);

/**
 * Points the stable root at a checkout: created when missing, repointed when it names another
 * checkout, left alone when it already does. Anything there that is not a link is the user's, so it
 * is never replaced.
 */
export function ensureStableRoot(checkout: string, home = homedir()): "created" | "relinked" | "unchanged" {
  const link = stableRoot(home);
  // The real path, so running the installer through the link never points the link at itself.
  const target = realpathSync(checkout);
  const stat = lstatSync(link, { throwIfNoEntry: false });
  if (stat && !stat.isSymbolicLink()) {
    if (realpathSync(link) === target) return "unchanged";
    throw new Error(`${link} exists and is not a link; move it away so it can point at ${target}`);
  }
  if (stat && readlinkSync(link) === target) return "unchanged";
  swapLink(link, target);
  return stat ? "relinked" : "created";
}

/** A new link renamed over the old one swaps it in one step, so a hook firing meanwhile still finds its target. */
function swapLink(link: string, target: string) {
  mkdirSync(dirname(link), { recursive: true });
  const temp = `${link}.${process.pid}`;
  rmSync(temp, { force: true });
  symlinkSync(target, temp);
  renameSync(temp, link);
}

/**
 * Links a skill the factory ships (skills/<name>) into the user's Claude Code skills, through the
 * stable root so it follows the checkout. A link elsewhere is repointed; anything there that is not
 * a link is the user's own skill and is kept.
 */
export function linkSkill(name: string, home = homedir()): "created" | "relinked" | "unchanged" | "kept" {
  const link = join(home, ".claude/skills", name);
  const target = join(stableRoot(home), "skills", name);
  const stat = lstatSync(link, { throwIfNoEntry: false });
  if (stat && !stat.isSymbolicLink()) return "kept";
  if (stat && readlinkSync(link) === target) return "unchanged";
  swapLink(link, target);
  return stat ? "relinked" : "created";
}
