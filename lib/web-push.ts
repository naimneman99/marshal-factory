import { sendNotification, type PushSubscription, type RequestOptions, type SendResult } from "web-push";
import { NOTIFY_WINDOW_MS, type Delivery, type Notifier } from "./notify";
import { forbidInTest } from "./test-mode";

// The Web Push notifier: each notice is encrypted for one browser and handed to that browser's push
// service (Apple's, Google's or Mozilla's), signed with the factory's VAPID keys. Only runners hold
// the private key; the panel has the public one, which a browser subscribes with.

export type VapidKeys = { publicKey: string; privateKey: string; subject: string };

/** The VAPID keys in a runner's env; null unless all three are set, so a runner without them sends nothing. */
export function vapidFromEnv(env: Record<string, string | undefined>): VapidKeys | null {
  const publicKey = env.VAPID_PUBLIC_KEY?.trim();
  const privateKey = env.VAPID_PRIVATE_KEY?.trim();
  const subject = env.VAPID_SUBJECT?.trim();
  return publicKey && privateKey && subject ? { publicKey, privateKey, subject } : null;
}

export type Send = (subscription: PushSubscription, payload: string, options: RequestOptions) => Promise<Pick<SendResult, "statusCode">>;

/** What the push service's refusal says, for the log and Settings: its status and the start of its body. */
function refusal(error: unknown): { status: number | null; text: string } {
  const e = error as { statusCode?: unknown; body?: unknown; message?: unknown };
  const status = typeof e?.statusCode === "number" ? e.statusCode : null;
  const body = typeof e?.body === "string" ? e.body.trim().slice(0, 200) : "";
  const message = error instanceof Error ? error.message : String(error);
  return { status, text: status ? `${status}${body ? ` ${body}` : ""}` : message };
}

/** A push service answers 404 or 410 for a subscription the browser dropped; it never comes back. */
const GONE = new Set([404, 410]);
/** Longer than a push service takes, short enough that a hung one never stalls the runner's queue. */
const TIMEOUT_MS = 10_000;

/** The real push services; a regression copies devices from production, so it must never reach them. */
const pushServices: Send = (subscription, payload, options) => {
  forbidInTest("Web Push");
  return sendNotification(subscription, payload, options);
};

export function webPushNotifier(vapid: VapidKeys, send: Send = pushServices): Notifier {
  return {
    name: "web-push",
    async deliver(notice, devices) {
      const payload = JSON.stringify(notice);
      const options: RequestOptions = {
        vapidDetails: vapid,
        // A device that is off for longer gets nothing: by then the panel is the place to look.
        TTL: NOTIFY_WINDOW_MS / 1000,
        urgency: notice.urgent ? "high" : "normal",
        contentEncoding: "aes128gcm",
        timeout: TIMEOUT_MS,
      };
      const outcomes: Delivery[] = [];
      for (const device of devices) {
        try {
          await send({ endpoint: device.endpoint, keys: device.keys }, payload, options);
          outcomes.push({ ok: true });
        } catch (error) {
          const { status, text } = refusal(error);
          outcomes.push({ ok: false, gone: status !== null && GONE.has(status), error: text });
        }
      }
      return outcomes;
    },
  };
}
