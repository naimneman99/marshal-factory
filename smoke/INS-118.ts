import type { SmokeCheck } from "../scripts/smoke";

// INS-118: an inbox review whose assessment carries a playground offers What this PR does beside
// Try demo, and opens it in an iframe sandboxed to scripts only; Esc closes it. With no review in the
// inbox, or none with a playground, there is nothing to open, so it checks only that the inbox loads.
const check: SmokeCheck = async (page, { url }) => {
  await page.goto(new URL("/inbox", url).href);
  await page.getByText("Needs you").first().waitFor({ timeout: 30_000 });
  const reviews = page.locator("a[data-row]").filter({ hasText: "Ready for your review" });
  const hrefs = (await reviews.evaluateAll((links) => links.map((a) => a.getAttribute("href")))).filter((h): h is string => h !== null);
  for (const href of hrefs) {
    await page.goto(new URL(href, url).href);
    const detail = page.locator('aside[aria-label$=" details"]');
    await detail.getByRole("button", { name: /^(Try demo|Stop demo|Starting demo|Stopping demo)$/ }).waitFor({ timeout: 30_000 });
    const open = detail.getByRole("button", { name: "What this PR does" });
    if ((await open.count()) === 0) continue;
    await open.click();
    const iframe = detail.getByRole("region", { name: "What this PR does" }).locator("iframe");
    await iframe.waitFor({ timeout: 10_000 });
    const sandbox = await iframe.getAttribute("sandbox");
    if (sandbox !== "allow-scripts") throw new Error(`the playground iframe has sandbox="${sandbox}", not "allow-scripts"`);
    await page.keyboard.press("Escape");
    await iframe.waitFor({ state: "detached", timeout: 5_000 }).catch(() => {
      throw new Error("Esc did not close the playground");
    });
  }
};

export default check;
