"use server";

import { db } from "@/db/client";
import { auth } from "@/lib/auth/server";
import type { DemoAction } from "@/lib/demo";
import { requestDemo, type DemoDeps } from "@/lib/demo-actions";
import type { JobId } from "@/lib/sources/shapes";

const deps: DemoDeps = {
  db,
  user: async () => (await auth.getSession()).data?.user,
};

export async function requestReviewDemo(jobId: JobId, action: DemoAction) {
  return requestDemo(deps, jobId, action);
}
