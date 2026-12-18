import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

// Every machine, and every sandbox, exposes its live factory checkout at the same place under the
// user's home. A target repo's committed wiring names that place, so it works for whoever runs it.

const STABLE = ".local/share/marshal-factory";

/** What committed wiring names: a shell expands ${HOME} in a hook command, and Claude Code in .mcp.json. */
export const COMMITTED_ROOT = `\${HOME}/${STABLE}`;

export const stableRoot = (home = homedir()) => join(home, STABLE);

/**
 * Gitignored, so a clone lacks them: the database and service secrets, and the Neon project the
 * rollout deploys the ingest Function to (`neon init` writes `.neon`; without it `neon` refuses an
 * account with several projects).
 */
const LOCAL_FILES = [".env.local", ".neon"];

/** The live checkout's `.env.local`: the service secrets a checkout without its own reads from. */
export const liveEnvFile = (home = homedir()) => join(stableRoot(home), ".env.local");

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();

/**
 * Makes the stable root the live checkout: a clone of its own that nobody edits, which rollout moves
 * from one ref to the next. Missing, it is cloned from `source`; a link, as installers made before,
 * is replaced by one. The clone starts at the source's commit, fetches from the source's origin,
 * and gets the source's .env.local and .neon and its own node_modules, so it runs as the source did. A
 * checkout already there is left alone; a directory that is no checkout is the user's, so it throws.
 */
export function ensureLiveCheckout(source: string, home = homedir()): "cloned" | "replaced" | "unchanged" {
  const root = stableRoot(home);
  const stat = lstatSync(root, { throwIfNoEntry: false });
  if (stat && !stat.isSymbolicLink()) {
    if (existsSync(join(root, ".git"))) return "unchanged";
    throw new Error(`${root} exists and is not a git checkout; move it away so the live checkout can be cloned there`);
  }
  // The real path, so running an installer through the old link clones what it names, not the link.
  const from = realpathSync(source);
  mkdirSync(dirname(root), { recursive: true });
  const temp = `${root}.${process.pid}`;
  rmSync(temp, { recursive: true, force: true });
  try {
    git(dirname(root), "clone", "-q", "--no-checkout", from, temp);
    const origin = (() => {
      try {
        return git(from, "remote", "get-url", "origin");
      } catch {
        return undefined;
      }
    })();
    if (origin) git(temp, "remote", "set-url", "origin", origin);
    git(temp, "checkout", "-q", "--detach", git(from, "rev-parse", "HEAD"));
    for (const file of LOCAL_FILES) if (existsSync(join(from, file))) copyFileSync(join(from, file), join(temp, file));
    execFileSync("bun", ["install", "--frozen-lockfile"], { cwd: temp, stdio: "pipe" });
    // A directory cannot be renamed over a link, so a hook firing between these two finds nothing.
    if (stat) rmSync(root);
    renameSync(temp, root);
  } catch (error) {
    rmSync(temp, { recursive: true, force: true });
    throw error;
  }
  return stat ? "replaced" : "cloned";
}

/** The commit `ref`, a tag or else a branch, names on the checkout's origin, fetched fresh so a moved tag counts. */
export function fetchRef(checkout: string, ref: string) {
  git(checkout, "fetch", "-q", "--tags", "--force", "origin");
  for (const name of [`refs/tags/${ref}`, `refs/remotes/origin/${ref}`]) {
    try {
      return git(checkout, "rev-parse", "--verify", "-q", `${name}^{commit}`);
    } catch {
      // not this kind of ref
    }
  }
  throw new Error(`origin has no tag or branch ${ref}`);
}

/** Checks the live checkout out at a commit with no branch, so the commit it runs is the one rollout chose. */
export function checkOutDetached(checkout: string, commit: string) {
  git(checkout, "checkout", "-q", "--detach", commit);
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
