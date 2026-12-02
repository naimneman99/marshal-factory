"use client";

import { CheckIcon, TriangleAlertIcon, XIcon } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useState, useTransition, type ReactNode } from "react";
import { pushTestStatus, removeDevice, saveNotifications, sendPushTest, setDeviceScope, subscribeDevice } from "@/app/actions/notifications";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardFooter } from "@/components/ui/card";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { toastManager } from "@/components/ui/toast";
import type { PushReadiness } from "@/lib/machine";
import { PUSH_SCOPES, SCOPE_LABELS, type DeviceView, type NotificationConfig, type NotificationsView, type PushScope } from "@/lib/notifications";
import { MAX_FAILURES, NOTIFY_TOGGLES, TOGGLE_LABELS, type NotifyToggle } from "@/lib/notify";
import { SettingsSection } from "./settings-section";
import { ShortTime, useAfterHydration } from "./time";

const POLL_MS = 1_500;
const GIVE_UP_MS = 60_000;
const PANEL_KEY = process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY ?? "";

const Cmd = ({ children }: { children: string }) => <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs">{children}</code>;

const warn = <TriangleAlertIcon key="i" className="mt-0.5 size-4 shrink-0 text-warning" />;

function Status({ push }: { push: PushReadiness | null }) {
  const [icon, label, howTo]: [ReactNode, ReactNode, ReactNode] = !PANEL_KEY
    ? [
        <XIcon key="i" className="mt-0.5 size-4 shrink-0 text-destructive" />,
        "The panel has no VAPID public key",
        <>
          Set <Cmd>NEXT_PUBLIC_VAPID_PUBLIC_KEY</Cmd> in the panel&apos;s environment to the runners&apos; <Cmd>VAPID_PUBLIC_KEY</Cmd> and redeploy.
        </>,
      ]
    : !push
      ? [warn, "No online runner reports Web Push yet", "Runners report it with their inventory, at startup and every few minutes."]
      : push.publicKeys.length === 0
        ? [
            <XIcon key="i" className="mt-0.5 size-4 shrink-0 text-destructive" />,
            "No runner can send notifications",
            <>
              Add <Cmd>VAPID_PUBLIC_KEY</Cmd>, <Cmd>VAPID_PRIVATE_KEY</Cmd> and <Cmd>VAPID_SUBJECT</Cmd> to a runner checkout&apos;s <Cmd>.env.local</Cmd>{" "}
              (<Cmd>bun scripts/vapid-keys.ts</Cmd> makes a pair) and restart the runner.
            </>,
          ]
        : push.publicKeys.some((key) => key !== PANEL_KEY)
          ? [warn, "A runner sends with another VAPID key than the panel's", "Every runner and the panel need the same key pair, or push services refuse the runner's sends."]
          : [<CheckIcon key="i" className="mt-0.5 size-4 shrink-0 text-success" />, "Web Push ready", null];
  return (
    <div className="flex gap-2.5 rounded-lg border p-3 text-sm">
      {icon}
      <div className="flex min-w-0 flex-col gap-0.5">
        <span>{label}</span>
        {howTo && <span className="text-muted-foreground">{howTo}</span>}
      </div>
    </div>
  );
}

/** What this browser can do: Web Push needs a secure context, a service worker and, on iOS, the panel added to the Home Screen. */
type Support = "unknown" | "insecure" | "unsupported" | "denied" | "ready";

const readSupport = (): Support => {
  if (!window.isSecureContext) return "insecure";
  if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) return "unsupported";
  return Notification.permission === "denied" ? "denied" : "ready";
};

const SUPPORT_TEXT: Record<Exclude<Support, "ready" | "unknown">, string> = {
  insecure: "Notifications need the panel on HTTPS, such as through tailscale serve or Vercel.",
  unsupported: "This browser can't receive notifications. On an iPhone or iPad, add the panel to the Home Screen and open it from there.",
  denied: "Notifications are blocked for this site. Allow them in the browser's site settings, then enable them here.",
};

const base64url = (buffer: ArrayBuffer | null) => (buffer ? btoa(String.fromCharCode(...new Uint8Array(buffer))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "") : "");
const fromBase64url = (text: string) => Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));

function ScopeSelect({ id, value, onChange, disabled }: { id: string; value: PushScope; onChange: (scope: PushScope) => void; disabled?: boolean }) {
  return (
    <Select items={PUSH_SCOPES.map((s) => ({ value: s, label: SCOPE_LABELS[s] }))} value={value} onValueChange={(next) => next && onChange(next)} disabled={disabled}>
      <SelectTrigger id={id} className="w-full sm:w-64">
        <SelectValue />
      </SelectTrigger>
      <SelectPopup>
        {PUSH_SCOPES.map((s) => (
          <SelectItem key={s} value={s}>
            {SCOPE_LABELS[s]}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

function deviceState(device: DeviceView) {
  if (device.failed_count >= MAX_FAILURES) return `Paused after ${device.failed_count} failed sends; enable it again on that device.`;
  if (device.failed_count > 0) return `${device.failed_count} failed ${device.failed_count === 1 ? "send" : "sends"} in a row`;
  return null;
}

export function NotificationsCard({ saved, push }: { saved: NotificationsView; push: PushReadiness | null }) {
  const router = useRouter();
  const current = saved.config;
  const browserZone = useAfterHydration(() => Intl.DateTimeFormat().resolvedOptions().timeZone, "UTC");
  const browserSupport = useAfterHydration<Support>(readSupport, "unknown");
  // Set when the permission prompt was answered with no, which the browser reports only on asking.
  const [refused, setRefused] = useState(false);
  const support: Support = refused ? "denied" : browserSupport;
  const [endpoint, setEndpoint] = useState<string | null>(null);

  const [events, setEvents] = useState(current.events);
  const [quietOn, setQuietOn] = useState(current.quietHours !== null);
  const [start, setStart] = useState(current.quietHours?.start ?? "22:00");
  const [end, setEnd] = useState(current.quietHours?.end ?? "07:00");
  const [zone, setZone] = useState<string | null>(current.quietHours?.timeZone ?? null);
  const [newScope, setNewScope] = useState<PushScope>("mine");
  const [failure, setFailure] = useState<string | null>(null);
  const [savedNow, setSavedNow] = useState<string | null>(null);
  const [saving, startSaving] = useTransition();
  const [deviceBusy, startDevice] = useTransition();
  const [testing, setTesting] = useState(false);

  // The browser's own subscription decides which saved device is this one.
  useEffect(() => {
    if (browserSupport === "unknown" || browserSupport === "insecure" || browserSupport === "unsupported") return;
    void navigator.serviceWorker.ready.then((registration) => registration.pushManager.getSubscription()).then((subscription) => setEndpoint(subscription?.endpoint ?? null));
  }, [browserSupport]);

  const thisDevice = saved.devices.find((d) => d.endpoint === endpoint) ?? null;
  const others = saved.devices.filter((d) => d !== thisDevice);

  const config: NotificationConfig = {
    events,
    quietHours: quietOn ? { start: start.slice(0, 5), end: end.slice(0, 5), timeZone: (zone ?? browserZone).trim() } : null,
  };
  const unchanged = JSON.stringify(config) === JSON.stringify(current);
  const edit = <T,>(set: (value: T) => void) => (value: T) => {
    set(value);
    setSavedNow(null);
  };

  const submit = () => {
    setFailure(null);
    startSaving(async () => {
      const outcome = await saveNotifications(config);
      if (!outcome.ok) return setFailure(outcome.message);
      setSavedNow(outcome.message ?? "Saved. The runner uses it on its next tick.");
      router.refresh();
    });
  };

  const enable = () => {
    setFailure(null);
    startDevice(async () => {
      try {
        if (!PANEL_KEY) return setFailure("The panel has no NEXT_PUBLIC_VAPID_PUBLIC_KEY.");
        if ((await Notification.requestPermission()) !== "granted") {
          setRefused(Notification.permission === "denied");
          return setFailure("Notifications were not allowed.");
        }
        const registration = await navigator.serviceWorker.ready;
        let subscription = await registration.pushManager.getSubscription();
        // A subscription made with another key is refused by the push service whatever the runner sends.
        if (subscription && base64url(subscription.options.applicationServerKey) !== PANEL_KEY) {
          await subscription.unsubscribe();
          subscription = null;
        }
        subscription ??= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: fromBase64url(PANEL_KEY) });
        const { endpoint: subscribed, keys } = subscription.toJSON();
        const outcome = await subscribeDevice({ endpoint: subscribed ?? "", keys: { p256dh: keys?.p256dh ?? "", auth: keys?.auth ?? "" }, scope: newScope });
        if (!outcome.ok) return setFailure(outcome.message);
        setEndpoint(subscription.endpoint);
        router.refresh();
      } catch (error) {
        setFailure(`This browser could not subscribe: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
  };

  const disable = () => {
    setFailure(null);
    startDevice(async () => {
      const registration = await navigator.serviceWorker.ready;
      await (await registration.pushManager.getSubscription())?.unsubscribe();
      if (thisDevice) {
        const outcome = await removeDevice(thisDevice.id);
        if (!outcome.ok) return setFailure(outcome.message);
      }
      setEndpoint(null);
      router.refresh();
    });
  };

  const act = (run: () => Promise<{ ok: boolean; message?: string }>) => () => {
    setFailure(null);
    startDevice(async () => {
      const outcome = await run();
      if (!outcome.ok) return setFailure(outcome.message ?? "That did not work.");
      router.refresh();
    });
  };

  const test = async () => {
    setFailure(null);
    setTesting(true);
    try {
      const sent = await sendPushTest(crypto.randomUUID());
      if (!sent.ok) return setFailure(sent.message);
      const started = Date.now();
      while (Date.now() - started < GIVE_UP_MS) {
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
        const outcome = await pushTestStatus(sent.intentId);
        if (outcome.status === "pending") continue;
        if (outcome.status === "done") toastManager.add({ type: "success", title: outcome.message });
        else setFailure(outcome.message);
        router.refresh();
        return;
      }
      setFailure("No runner has sent it yet. Check that one is online on the Machines page.");
    } finally {
      setTesting(false);
    }
  };

  return (
    <SettingsSection
      id="notifications"
      title="Notifications"
      description="The runner notifies your devices when a job needs you, and when the factory merges or reverts on its own. A notification opens the panel on that job; the Inbox is where you act."
    >
      <Card>
        <CardContent className="flex flex-col gap-6">
          <Status push={push} />
          <div className="flex flex-col gap-3">
            <label className="flex items-center justify-between gap-3 text-sm">
              <span className="font-medium">This device</span>
              <Switch
                checked={thisDevice !== null}
                onCheckedChange={(on) => (on ? enable() : disable())}
                disabled={deviceBusy || support === "unknown" || support === "insecure" || support === "unsupported" || (support === "denied" && !thisDevice)}
              />
            </label>
            {support !== "ready" && support !== "unknown" && <p className="text-sm text-muted-foreground">{SUPPORT_TEXT[support]}</p>}
            <Field>
              <FieldLabel htmlFor="notify-scope">Notify this device about</FieldLabel>
              <ScopeSelect
                id="notify-scope"
                value={thisDevice?.scope ?? newScope}
                onChange={(scope) => (thisDevice ? act(() => setDeviceScope(thisDevice.id, scope))() : setNewScope(scope))}
                disabled={deviceBusy}
              />
              <FieldDescription>
                A job goes to the devices of its responsible person, or to everyone&apos;s while it has none. All jobs makes this device the
                other partners&apos; backup.
                {thisDevice && deviceState(thisDevice) && <span className="block text-warning">{deviceState(thisDevice)}</span>}
              </FieldDescription>
            </Field>
            {others.length > 0 && (
              <div className="flex flex-col gap-2">
                <span className="text-sm font-medium">Your other devices</span>
                {others.map((device) => (
                  <div key={device.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border p-3 text-sm">
                    <div className="flex min-w-0 flex-col gap-0.5">
                      <span>{device.device}</span>
                      <span className="text-muted-foreground">
                        {SCOPE_LABELS[device.scope]} · {device.last_success_at ? <>last notified <ShortTime date={device.last_success_at} /></> : "not notified yet"}
                      </span>
                      {deviceState(device) && <span className="text-warning">{deviceState(device)}</span>}
                    </div>
                    <Button variant="outline" size="sm" onClick={act(() => removeDevice(device.id))} disabled={deviceBusy}>
                      Remove
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </div>
          <div className="flex flex-col gap-3">
            <span className="text-sm font-medium">Notify me about</span>
            {NOTIFY_TOGGLES.map((toggle: NotifyToggle) => (
              <label key={toggle} className="flex items-center justify-between gap-3 text-sm">
                <span>{TOGGLE_LABELS[toggle]}</span>
                <Switch checked={events[toggle]} onCheckedChange={(on) => edit(setEvents)({ ...events, [toggle]: on })} />
              </label>
            ))}
          </div>
          <div className="flex flex-col gap-3">
            <label className="flex items-center justify-between gap-3 text-sm">
              <span className="font-medium">Quiet hours</span>
              <Switch checked={quietOn} onCheckedChange={edit(setQuietOn)} />
            </label>
            {quietOn && (
              <div className="grid gap-3 sm:grid-cols-3">
                <Field>
                  <FieldLabel htmlFor="notify-quiet-start">From</FieldLabel>
                  <Input id="notify-quiet-start" type="time" value={start} onChange={(e) => edit(setStart)(e.target.value)} />
                </Field>
                <Field>
                  <FieldLabel htmlFor="notify-quiet-end">Until</FieldLabel>
                  <Input id="notify-quiet-end" type="time" value={end} onChange={(e) => edit(setEnd)(e.target.value)} />
                </Field>
                <Field>
                  <FieldLabel htmlFor="notify-quiet-zone">Time zone</FieldLabel>
                  <Input id="notify-quiet-zone" value={zone ?? browserZone} onChange={(e) => edit(setZone)(e.target.value)} />
                </Field>
              </div>
            )}
            <p className="text-sm text-muted-foreground">
              The events and quiet hours are yours; each partner sets their own. During quiet hours only failed reverts and stops that couldn&apos;t
              be confirmed are sent. Anything else that still needs you when they end is sent then; what was resolved in the meantime is not sent at all.
            </p>
          </div>
          {failure && (
            <p role="alert" className="text-sm text-destructive">
              {failure}
            </p>
          )}
        </CardContent>
        <CardFooter className="gap-3 border-t">
          <Button onClick={submit} disabled={saving || unchanged}>
            {saving && <Spinner data-icon="inline-start" />}
            Save
          </Button>
          <Button variant="outline" onClick={() => void test()} disabled={testing || saved.devices.length === 0 || !push?.publicKeys.length}>
            {testing && <Spinner data-icon="inline-start" />}
            Send test
          </Button>
          {savedNow && unchanged && <span className="text-sm text-muted-foreground">{savedNow}</span>}
        </CardFooter>
      </Card>
    </SettingsSection>
  );
}
