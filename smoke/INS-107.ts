import type { SmokeCheck } from "../scripts/smoke";

// INS-107: the panel rebuilds its realtime client when a feed dies, so after a long offline spell
// the footer reads Live again on its own. It reads only the footer, so it holds with any jobs.
const OFFLINE_MS = Number(process.env.SMOKE_OFFLINE_MS ?? 180_000);

const check: SmokeCheck = async (page, { url }) => {
  await page.goto(new URL("/", url).href);
  const footer = page.locator("footer");
  const live = footer.getByText(/^Live\b/);
  await live.waitFor({ timeout: 30_000 });

  await page.context().setOffline(true);
  await page.waitForTimeout(OFFLINE_MS);
  await page.context().setOffline(false);

  try {
    await live.waitFor({ timeout: 10_000 });
  } catch {
    throw new Error(`footer did not read Live within 10 s of going online; it reads "${(await footer.innerText()).replace(/\s+/g, " ")}"`);
  }
};

export default check;
