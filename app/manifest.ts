import type { MetadataRoute } from "next";

// Installing the panel as an app is what lets a phone receive its Web Push notifications; iOS
// delivers them only to a Home Screen app.
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "Marshal Factory",
    short_name: "Factory",
    description: "Supervision panel for the Claude Code software factory",
    start_url: "/inbox",
    scope: "/",
    display: "standalone",
    background_color: "#18181b",
    theme_color: "#18181b",
    icons: [
      { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
      { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
  };
}
