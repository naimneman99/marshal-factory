"use client";

import { useEffect } from "react";

/**
 * Registers public/sw.js, which shows Web Push notifications and opens the panel from them. It
 * needs a secure context: HTTPS, or localhost while developing.
 */
export function ServiceWorker() {
  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch((error: unknown) => console.warn("service worker registration failed", error));
  }, []);
  return null;
}
