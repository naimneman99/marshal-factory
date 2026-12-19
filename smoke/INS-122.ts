import type { SmokeCheck } from "../scripts/smoke";

// INS-122: the Inbox shows the latest digest as one card, open or collapsed once seen, and never a
// list of older ones. It holds with no digest at all, which shows no card.
const check: SmokeCheck = async (page, { url }) => {
  await page.goto(new URL("/inbox", url).href);
  // The page renders its first rows on the server, so the list or the empty state is there before any feed connects.
  await page.locator('ul[aria-label="Needs you"]').or(page.getByText("Nothing needs you right now.")).waitFor({ timeout: 30_000 }).catch(() => {
    throw new Error("the Inbox showed neither its items nor its empty state within 30 s");
  });
  const cards = await page.locator('section[aria-label="Digest"], button[aria-label="Open the digest"]').count();
  if (cards > 1) throw new Error(`the Inbox shows ${cards} digest cards; it should show only the latest`);
};

export default check;
