import type { SmokeCheck } from "../scripts/smoke";

// INS-116: every panel page has the status bar with the runners' activity, and it opens the runner
// log. It reads only the bar, so it holds with no jobs and with no machine at all.
const PAGES = ["/inbox", "/backlog", "/", "/machines", "/repositories", "/settings"];
// What the bar reads once the machines feed and the clock are in; the fallback reads just "Runner".
const STATE = /^(Idle|Working|Runner offline since|No runner yet)\b|: (Idle|Working|Runner offline)/;

const check: SmokeCheck = async (page, { url }) => {
  for (const path of PAGES) {
    await page.goto(new URL(path, url).href);
    const bar = page.locator("footer").getByRole("button", { name: "Runner activity" });
    try {
      await bar.waitFor({ timeout: 30_000 });
    } catch {
      throw new Error(`${path}: no runner activity in the status bar within 30 s; the footer reads "${await page.locator("footer").innerText()}"`);
    }
    const text = (await bar.innerText()).replace(/\s+/g, " ").trim();
    if (!STATE.test(text)) throw new Error(`${path}: the status bar reads "${text}", not a runner state`);
  }

  await page.locator("footer").getByRole("button", { name: "Runner activity" }).click();
  const drawer = page.getByRole("dialog", { name: "Runner log" });
  try {
    await drawer.waitFor({ timeout: 5_000 });
  } catch {
    throw new Error("clicking the status bar did not open the runner log");
  }
};

export default check;
