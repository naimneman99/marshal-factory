import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { chromium, type BrowserContext, type Page } from "playwright";

// Runs the browser checks in smoke/<KEY>.ts against a panel as the owner, read-only.
//   bun scripts/smoke.ts [--url <panel>] [KEY …]
// Exits 0 when every check passed, 1 when any failed, 2 when there is no usable session.
// SMOKE_SESSION names another session file, such as one for a preview panel's test owner.

/** A smoke check: it throws to fail. */
export type SmokeCheck = (page: Page, context: { url: string }) => Promise<void>;
export type SmokeResult = { key: string; ok: true } | { key: string; ok: false; reason: string; error?: unknown };
export type SmokeRun = { kind: "ran"; results: SmokeResult[] } | { kind: "session"; message: string };

export const SMOKE_DIR = join(import.meta.dirname, "..", "smoke");
/** The live panel's local address, so a run does not depend on the tailnet. */
export const DEFAULT_URL = "http://127.0.0.1:3000";
export const SESSION_FILE = process.env.SMOKE_SESSION || join(homedir(), ".config", "marshal-factory", "smoke-session.json");
export const NO_SESSION = "smoke: no saved session, run bun scripts/smoke-login.ts";
export const SESSION_EXPIRED = "smoke: session expired, run bun scripts/smoke-login.ts";

const SIGN_IN = "/auth/sign-in";
const KEY_FILE = /^smoke\/([A-Z][A-Z0-9]*-\d+)\.ts$/;
// Sign-in and the sealed-query fetches are the only non-GET requests a read needs.
const ALLOWED_PREFIXES = ["/api/auth", "/api/live"];

/** Whether a smoke run lets a request through: every GET, and other methods only to the panel's auth and sealed-query paths. */
export function allowRequest(method: string, requestUrl: string, panelUrl: string) {
  if (method === "GET") return true;
  const target = new URL(requestUrl);
  if (target.origin !== new URL(panelUrl).origin) return false;
  return ALLOWED_PREFIXES.some((prefix) => target.pathname === prefix || target.pathname.startsWith(`${prefix}/`));
}

/** The keys of the smoke checks a list of changed paths adds or changes; a deleted file selects nothing. */
export function smokeKeys(files: readonly string[], exists: (path: string) => boolean = (path) => existsSync(join(SMOKE_DIR, "..", path))) {
  const keys = files.filter(exists).flatMap((file) => KEY_FILE.exec(file)?.[1] ?? []);
  return [...new Set(keys)];
}

export function resultLine(result: SmokeResult) {
  return result.ok ? `smoke:${result.key} passed` : `smoke:${result.key} failed ${result.reason}`;
}

export function exitCode(run: SmokeRun) {
  if (run.kind === "session") return 2;
  return run.results.every((result) => result.ok) ? 0 : 1;
}

/** The checks a rollout runs: those the diff since the last rollout added or changed; none when no rollout is recorded. */
export function rolloutSmokeKeys(changed: readonly string[] | null, exists?: (path: string) => boolean) {
  return changed === null ? [] : smokeKeys(changed, exists);
}

/** The Linear comment a result posts: on its own key's issue, with its result line. */
export function smokeComment(result: SmokeResult) {
  return { issue: result.key, body: resultLine(result) };
}

/** The revert to suggest for the commit that added a failing check; a squash merge has one parent and takes no -m. */
export function revertCommand(sha: string, parents: number) {
  return parents > 1 ? `git revert -m 1 ${sha}` : `git revert ${sha}`;
}

/** Whether the rollout's Smoke step passes: a missing or expired session fails no check, so only a failed check fails it. */
export function smokeStepPasses(run: SmokeRun) {
  return run.kind === "session" || exitCode(run) === 0;
}

/** Every check in smoke/, by key. */
export function allSmokeKeys() {
  if (!existsSync(SMOKE_DIR)) return [];
  return readdirSync(SMOKE_DIR).flatMap((name) => /^(.+)\.ts$/.exec(name)?.[1] ?? []).sort();
}

export type StorageState = Awaited<ReturnType<BrowserContext["storageState"]>>;

function readSession(file: string): StorageState | null {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as StorageState;
  } catch {
    return null;
  }
}

/** Saves an owner's session for smoke runs; it is a credential, so only its owner may read it. */
export function writeSession(file: string, state: StorageState) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify(state), { mode: 0o600 });
  chmodSync(file, 0o600);
}

function firstLine(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).split("\n")[0];
}

async function runCheck(context: BrowserContext, key: string, url: string): Promise<SmokeResult> {
  const file = join(SMOKE_DIR, `${key}.ts`);
  if (!existsSync(file)) return { key, ok: false, reason: `no smoke/${key}.ts` };
  const blocked: string[] = [];
  await context.route("**/*", (route) => {
    const request = route.request();
    if (allowRequest(request.method(), request.url(), url)) return route.continue();
    blocked.push(`${request.method()} ${request.url()}`);
    return route.abort("blockedbyclient");
  });
  const page = await context.newPage();
  try {
    const check = ((await import(file)) as { default?: unknown }).default;
    if (typeof check !== "function") return { key, ok: false, reason: `smoke/${key}.ts has no default export` };
    await (check as SmokeCheck)(page, { url });
    if (blocked.length) return { key, ok: false, reason: `write blocked ${blocked[0]}` };
    return { key, ok: true };
  } catch (error) {
    // A blocked write usually surfaces as some later failure; the write is the cause.
    if (blocked.length) return { key, ok: false, reason: `write blocked ${blocked[0]}`, error };
    return { key, ok: false, reason: firstLine(error), error };
  }
}

/** Runs the named checks, each on a fresh context, against a panel with the owner's saved session. */
export async function runSmoke({ url = DEFAULT_URL, keys, session = SESSION_FILE }: { url?: string; keys: readonly string[]; session?: string }): Promise<SmokeRun> {
  const saved = readSession(session);
  if (!saved) return { kind: "session", message: NO_SESSION };
  const browser = await chromium.launch();
  try {
    // The service worker would fetch outside the route filter.
    const open = (storageState: StorageState) => browser.newContext({ storageState, serviceWorkers: "block" });
    const probe = await open(saved);
    const page = await probe.newPage();
    await page.goto(new URL("/", url).href);
    if (new URL(page.url()).pathname.startsWith(SIGN_IN)) return { kind: "session", message: SESSION_EXPIRED };
    // Jobs passed through the auth middleware, which re-mints the cookie; keeping it extends the session.
    const fresh = await probe.storageState();
    await probe.close();
    writeSession(session, fresh);

    const results: SmokeResult[] = [];
    for (const key of keys) {
      const context = await open(fresh);
      try {
        results.push(await runCheck(context, key, url));
      } finally {
        await context.close();
      }
    }
    return { kind: "ran", results };
  } finally {
    await browser.close();
  }
}

// The repo has no Bun types; Bun sets main on the entry module.
if ((import.meta as ImportMeta & { main?: boolean }).main) {
  const { values, positionals } = parseArgs({ options: { url: { type: "string", default: DEFAULT_URL } }, allowPositionals: true });
  const run = await runSmoke({ url: values.url, keys: positionals.length ? positionals : allSmokeKeys() });
  if (run.kind === "session") console.log(run.message);
  else for (const result of run.results) console.log(resultLine(result));
  process.exit(exitCode(run));
}
