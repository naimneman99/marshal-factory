"use server";

import { headers } from "next/headers";
import { db } from "@/db/client";
import { machines } from "@/db/schema";
import { auth } from "@/lib/auth/server";
import { reportedPush } from "@/lib/machine";
import {
  pushTestOutcome,
  removeDevice as remove,
  requestPushTest,
  saveNotifications as save,
  setDeviceScope as setScope,
  subscribeDevice as subscribe,
  type DeviceInput,
  type NotificationDeps,
  type NotificationInput,
} from "@/lib/notifications";

const user = async () => (await auth.getSession()).data?.user;

const deps: NotificationDeps = {
  db,
  user,
  pushConfigured: async () => (reportedPush(await db.select().from(machines), Date.now())?.publicKeys.length ?? 0) > 0,
};

export async function saveNotifications(input: NotificationInput) {
  return save(deps, input);
}

export async function subscribeDevice(input: DeviceInput) {
  return subscribe(deps, input, (await headers()).get("user-agent"));
}

export async function removeDevice(id: string) {
  return remove(deps, id);
}

export async function setDeviceScope(id: string, scope: string) {
  return setScope(deps, id, scope);
}

export async function sendPushTest(requestId: string) {
  return requestPushTest(deps, requestId);
}

export async function pushTestStatus(intentId: string) {
  return pushTestOutcome(deps, intentId);
}
