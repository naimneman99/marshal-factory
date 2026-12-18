import { and, eq } from "drizzle-orm";
import { db } from "@/db/client";
import { jobPlaygrounds, jobs } from "@/db/schema";
import { parseJobKey } from "@/lib/live-queries";
import { PLAYGROUND_CSP } from "@/lib/playground";

/** The job's current assessment's playground; the proxy lets only the owner through. */
export async function GET(request: Request, { params }: RouteContext<"/api/jobs/[key]/playground">) {
  const key = parseJobKey((await params).key);
  if (!key) return Response.json({ error: "invalid playground" }, { status: 400 });
  const [job] = await db.select({ reportId: jobs.assessment_event_id }).from(jobs).where(eq(jobs.key, key));
  // `v` names the report the URL was made for; a newer report's playground gets a new URL.
  if (!job?.reportId || new URL(request.url).searchParams.get("v") !== job.reportId) return Response.json({ error: "no such playground" }, { status: 404 });
  const [playground] = await db
    .select({ html: jobPlaygrounds.html })
    .from(jobPlaygrounds)
    .where(and(eq(jobPlaygrounds.stage_event_id, job.reportId), eq(jobPlaygrounds.job_key, key)));
  if (!playground) return Response.json({ error: "no such playground" }, { status: 404 });
  return new Response(playground.html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": PLAYGROUND_CSP,
      "X-Content-Type-Options": "nosniff",
      // The URL names the report it belongs to, so the same URL always means the same page.
      "Cache-Control": "private, max-age=31536000, immutable",
    },
  });
}
