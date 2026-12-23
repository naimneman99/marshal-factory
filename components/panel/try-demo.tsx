"use client";

import { ExternalLinkIcon, PlayIcon, RotateCwIcon, SquareIcon } from "lucide-react";
import { useState } from "react";
import { requestReviewDemo } from "@/app/actions/demo";
import { Button } from "@/components/ui/button";
import type { PanelJobRow } from "@/lib/panel-jobs";
import { demoRefusal, demoSource, parseDemo, type DemoAction, type DemoTarget } from "@/lib/demo";
import { cn } from "@/lib/utils";
import { Time } from "./time";

/**
 * Try demo on a job's detail and its inbox item: the header button that starts or stops the job's
 * version (its PR head, or its merge commit once merged) on the job's runner machine, and the box
 * under the header that says where the demo is. Returned together so a failed request shows in the
 * box. Both follow jobs.demo, which the runner keeps current. Before the job's first PR the button
 * shows disabled, saying why. A caller that heads the box itself passes titled: false; the
 * repository's section passes target: "main" to run the default branch's head on the job's runner.
 */
export function useTryDemo(
  job: PanelJobRow | undefined,
  machineName: string | null,
  { titled = true, target = "job" }: { titled?: boolean; target?: DemoTarget } = {},
) {
  const [busy, setBusy] = useState<DemoAction | null>(null);
  const [error, setError] = useState<string | null>(null);
  const demo = job ? parseDemo(job.demo) : null;
  const refusal = job ? demoRefusal(job) : null;

  const act = async (action: DemoAction) => {
    if (!job) return;
    setBusy(action);
    setError(null);
    const result = await requestReviewDemo(job.id, action, target).catch((e: unknown) => ({ ok: false as const, message: String(e) }));
    if (!result.ok) setError(result.message);
    setBusy(null);
  };

  if (!job) return { button: null, status: null };
  const what = target === "main" ? "the default branch's head" : demoSource(job).kind === "merged" ? "the merge commit" : "the PR head";

  const pending = demo?.status === "starting" || demo?.status === "stopping";
  const button =
    demo?.status === "running" ? (
      <Button variant="outline" size="sm" loading={busy === "stop"} onClick={() => void act("stop")}>
        <SquareIcon data-icon="inline-start" />
        Stop demo
      </Button>
    ) : (
      <Button
        variant="outline"
        size="sm"
        loading={busy === "start" || pending}
        disabled={refusal !== null || pending}
        title={refusal ?? `Run ${what} on the job's machine`}
        onClick={() => void act("start")}
      >
        <PlayIcon data-icon="inline-start" />
        {demo?.status === "starting" ? "Starting demo" : demo?.status === "stopping" ? "Stopping demo" : "Try demo"}
      </Button>
    );

  const on = machineName ? ` on ${machineName}` : "";
  const status =
    demo || error ? (
      <div
        className={cn(
          "mx-4.5 mb-3.5 flex flex-col gap-1 rounded-lg border px-3 py-2.5 text-xs",
          demo?.status === "failed" || error ? "border-destructive/40 bg-destructive/10" : "border-border bg-muted/40",
        )}
      >
        {titled && <div className="font-semibold">Demo</div>}
        {demo?.status === "starting" && <p className="text-muted-foreground">Waiting for the runner{on} to check out {what} and start it…</p>}
        {demo?.status === "stopping" && <p className="text-muted-foreground">Waiting for the runner{on} to stop it…</p>}
        {demo?.status === "running" && (
          <>
            <p className="text-muted-foreground">
              Running{on} at {demo.source === "main" ? "the default branch's head " : demo.source === "merged" ? "the merge commit " : demo.source === "pr" ? "the PR head " : ""}
              <span className="font-mono">{demo.head.slice(0, 7)}</span> since <Time date={new Date(demo.startedAt)} />.{" "}
              {demo.url ? "It answers on the machine's localhost." : "Its window is open on that machine."} Setup runs first, so the first launch can take a while.
            </p>
            <div className="mt-1 flex flex-wrap items-center gap-2">
              {demo.url && (
                <Button render={<a href={demo.url} target="_blank" rel="noreferrer" />} variant="outline" size="sm">
                  Open {demo.url}
                  <ExternalLinkIcon data-icon="inline-end" />
                </Button>
              )}
              <Button variant="ghost" size="sm" loading={busy === "start"} onClick={() => void act("start")}>
                <RotateCwIcon data-icon="inline-start" />
                {target === "main"
                  ? "Restart at main's latest push"
                  : demoSource(job).kind === "merged"
                    ? demo.source === "merged"
                      ? "Restart"
                      : "Restart at the merge commit"
                    : "Restart at the latest push"}
              </Button>
            </div>
          </>
        )}
        {demo?.status === "stopped" && (
          <p className="text-muted-foreground">
            Stopped <Time date={new Date(demo.at)} />: {demo.reason}
          </p>
        )}
        {demo?.status === "failed" && (
          <>
            <p className="text-destructive">{demo.message}</p>
            {demo.log && (
              <details>
                <summary className="cursor-pointer text-muted-foreground">Last lines of its log</summary>
                <pre className="mt-1 max-h-60 overflow-auto whitespace-pre-wrap font-mono text-[11px]">{demo.log}</pre>
              </details>
            )}
          </>
        )}
        {error && (
          <p role="alert" className="text-destructive">
            {error}
          </p>
        )}
      </div>
    ) : null;

  return { button, status };
}
