// The panel's service worker: it shows the runner's Web Push notifications and opens the panel
// page a notification points at. It caches nothing, so the panel always loads live.

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

// The payload is lib/notify.ts's Notice. Every push must show a notification, or the browser
// shows its own and may drop the subscription, so one that cannot be read still shows something.
self.addEventListener("push", (event) => {
  let notice = { title: "Marshal Factory", body: "Something needs you.", url: "/inbox", tag: undefined, urgent: false };
  try {
    notice = { ...notice, ...event.data.json() };
  } catch {}
  event.waitUntil(
    self.registration.showNotification(notice.title, {
      body: notice.body,
      tag: notice.tag,
      data: { url: notice.url },
      icon: "/icons/icon-192.png",
      badge: "/icons/badge-96.png",
      // Urgent ones stay on screen until they are seen: main is red, or an agent may still be spending.
      requireInteraction: notice.urgent,
    }),
  );
});

// Focuses a panel window that is already open, on the notification's page, or opens one.
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = new URL(event.notification.data?.url ?? "/inbox", self.location.origin).href;
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const open = windows.find((client) => new URL(client.url).origin === self.location.origin);
      if (open) {
        const focused = await open.focus();
        // navigate only works on a window this worker controls; otherwise open the page beside it.
        if (await focused.navigate(url).catch(() => null)) return;
      }
      await self.clients.openWindow(url);
    })(),
  );
});
