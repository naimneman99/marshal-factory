import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";
import { chromium } from "playwright";
import { DEFAULT_URL, SESSION_FILE, writeSession } from "./smoke";

// Signs the owner in once for smoke runs and saves the session as Playwright storage state, mode 0600.
//   bun scripts/smoke-login.ts [--url <panel>]
// It asks for the email, the password and, when the panel emails one, the code. SMOKE_EMAIL and
// SMOKE_PASSWORD answer the first two without a prompt; SMOKE_SESSION names another session file.

const SIGN_IN = "/auth/sign-in";
const { values } = parseArgs({ options: { url: { type: "string", default: DEFAULT_URL } } });
const url = values.url;

function ask(question: string, { secret = false } = {}) {
  const tty = secret && process.stdin.isTTY;
  if (tty) execFileSync("stty", ["-echo"], { stdio: "inherit" });
  try {
    const answer = prompt(question)?.trim();
    if (!answer) throw new Error(`smoke-login: no answer to "${question}"`);
    return answer;
  } finally {
    if (tty) {
      execFileSync("stty", ["echo"], { stdio: "inherit" });
      process.stdout.write("\n");
    }
  }
}

const email = process.env.SMOKE_EMAIL || ask("Owner email:");
const password = process.env.SMOKE_PASSWORD || ask("Password:", { secret: true });

const browser = await chromium.launch();
try {
  const context = await browser.newContext({ serviceWorkers: "block" });
  const page = await context.newPage();
  await page.goto(new URL(SIGN_IN, url).href);
  await page.locator("#email").fill(email);
  await page.locator("#password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();

  const signedIn = page.waitForURL((current) => !current.pathname.startsWith("/auth/"), { timeout: 30_000 }).then(() => "in" as const);
  const code = page.locator("#otp").waitFor({ timeout: 30_000 }).then(() => "code" as const);
  const refused = page.locator("form").getByRole("alert").waitFor({ timeout: 30_000 }).then(() => "refused" as const);
  const outcome = await Promise.any([signedIn, code, refused]);
  if (outcome === "refused") throw new Error(`smoke-login: ${(await page.locator("form").getByRole("alert").innerText()).replace(/\s+/g, " ")}`);
  if (outcome === "code") {
    await page.locator("#otp").fill(ask(`Code emailed to ${email}:`));
    await page.getByRole("button", { name: "Verify", exact: true }).click();
    await page.waitForURL((current) => !current.pathname.startsWith("/auth/"), { timeout: 30_000 });
  }
  if (new URL(page.url()).pathname.startsWith("/auth/forbidden")) throw new Error(`smoke-login: ${email} is not the panel's owner`);
  writeSession(SESSION_FILE, await context.storageState());
  console.log(`smoke-login: saved the session for ${email} at ${SESSION_FILE}`);
} finally {
  await browser.close();
}
