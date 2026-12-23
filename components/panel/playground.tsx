"use client";

import { SparklesIcon, XIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import type { PanelJobRow } from "@/lib/panel-jobs";
import { parseAssessment } from "@/lib/assessment";
import { playgroundUrl } from "@/lib/playground";
import { cn } from "@/lib/utils";
import { FullViewToggle, isFreeEscape } from "./full-view";

type View = "closed" | "inline" | "full";

/**
 * What this PR does, beside Try demo on a job's detail and its inbox item: the button that opens the
 * playground the job's current assessment attached, and the viewer under the header. Without a
 * playground both are null. The viewer is a sandboxed iframe (the route also serves it under
 * `sandbox allow-scripts`), so the agent's HTML runs in an opaque origin with no reach into the panel.
 */
export function usePlayground(job: PanelJobRow | undefined) {
  const playground = job && parseAssessment(job.merge_assessment)?.playground;
  const src = playground && job ? playgroundUrl(job.key, job.assessment_event_id) : null;
  // Keyed by the URL, so another job or a newer report starts closed.
  const [state, setState] = useState<{ src: string | null; view: View }>({ src: null, view: "closed" });
  const view = state.src === src ? state.view : "closed";
  const setView = (next: View) => setState({ src, view: next });

  useEffect(() => {
    if (view === "closed") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (!isFreeEscape(e)) return;
      // Claims the key ahead of the detail's own Esc, which would leave its full view.
      e.preventDefault();
      setState({ src, view: "closed" });
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [view, src]);

  if (!playground || !src) return { button: null, panel: null };

  const button = (
    <Button variant="outline" size="sm" aria-pressed={view !== "closed"} title={playground.title} onClick={() => setView(view === "closed" ? "inline" : "closed")}>
      <SparklesIcon data-icon="inline-start" />
      What this PR does
    </Button>
  );

  const full = view === "full";
  const panel =
    view === "closed" ? null : (
      <section
        aria-label="What this PR does"
        className={cn("flex flex-col overflow-hidden border bg-card", full ? "fixed inset-0 z-50" : "mx-4.5 mb-3.5 rounded-lg")}
      >
        <div className="flex items-center gap-2 border-b px-3 py-1.5 text-xs">
          <span className="font-semibold">What this PR does</span>
          <span className="min-w-0 truncate text-muted-foreground">{playground.title}</span>
          <span className="ms-auto flex shrink-0 items-center gap-0.5">
            <FullViewToggle full={full} onToggle={() => setView(full ? "inline" : "full")} />
            <Button variant="ghost" size="icon-sm" aria-label="Close playground" onClick={() => setView("closed")}>
              <XIcon />
            </Button>
          </span>
        </div>
        <iframe src={src} title={playground.title} sandbox="allow-scripts" className={cn("w-full bg-white", full ? "min-h-0 flex-1" : "h-[28rem]")} />
      </section>
    );

  return { button, panel };
}
