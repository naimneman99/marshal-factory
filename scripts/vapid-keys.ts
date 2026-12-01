import { generateVAPIDKeys } from "web-push";

// Prints a fresh VAPID key pair for Web Push, as env lines to paste:
//   bun scripts/vapid-keys.ts [mailto:you@example.com]
// The three VAPID_ lines go in every runner checkout's .env.local, and NEXT_PUBLIC_VAPID_PUBLIC_KEY
// (the same public key) in the panel's environment. Every runner and the panel must share one pair:
// a browser subscribes with the public key, and its push service refuses a send signed by another.
// A new pair makes every device subscribed with the old one enable notifications again.

const subject = process.argv[2] ?? "mailto:you@example.com";
if (!/^(mailto:|https:\/\/)/.test(subject)) {
  console.error("The subject is a mailto: address or an https: URL, such as mailto:you@example.com.");
  process.exit(1);
}
const { publicKey, privateKey } = generateVAPIDKeys();
console.log(`VAPID_PUBLIC_KEY=${publicKey}`);
console.log(`VAPID_PRIVATE_KEY=${privateKey}`);
console.log(`VAPID_SUBJECT=${subject}`);
console.log(`NEXT_PUBLIC_VAPID_PUBLIC_KEY=${publicKey}`);
