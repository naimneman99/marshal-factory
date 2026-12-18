import type { WebSocketRoute } from "playwright";
import type { SmokeCheck } from "../scripts/smoke";

// INS-107: the panel rebuilds its realtime client when a feed dies, so after a long offline spell
// the footer reads Live again on its own. It reads only the footer, so it holds with any jobs.
const OFFLINE_MS = Number(process.env.SMOKE_OFFLINE_MS ?? 180_000);

const check: SmokeCheck = async (page, { url }) => {
  // Going offline leaves an open WebSocket alive in Chromium, so the check drops the feeds itself
  // and refuses new ones until it is back online, as a sleeping laptop or a lost network would.
  let offline = false;
  const open = new Set<WebSocketRoute>();
  await page.routeWebSocket(/.*/, (socket) => {
    if (offline) return void socket.close();
    const server = socket.connectToServer();
    open.add(socket);
    socket.onClose(() => {
      open.delete(socket);
      void server.close();
    });
    server.onClose(() => void socket.close());
  });

  await page.goto(new URL("/", url).href);
  const footer = page.locator("footer");
  const live = footer.getByText(/^Live\b/);
  const reads = async () => (await footer.innerText()).replace(/\s+/g, " ");
  await live.waitFor({ timeout: 30_000 }).catch(async () => {
    throw new Error(`footer did not read Live within 30 s of opening Jobs, before going offline; it reads "${await reads()}"`);
  });

  offline = true;
  await page.context().setOffline(true);
  await Promise.all([...open].map((socket) => socket.close()));
  await page.waitForTimeout(OFFLINE_MS);
  if (await live.isVisible()) throw new Error(`footer still read Live while offline, so nothing was tested; it reads "${await reads()}"`);
  offline = false;
  await page.context().setOffline(false);

  try {
    await live.waitFor({ timeout: 10_000 });
  } catch {
    throw new Error(`footer did not read Live within 10 s of going online; it reads "${await reads()}"`);
  }
};

export default check;
