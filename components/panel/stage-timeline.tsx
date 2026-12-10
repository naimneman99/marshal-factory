import type { EventRow } from "@/db/schema";
import { storedEventSchema, type Stage, type StoredEvent } from "@/lib/events";
import { cn } from "@/lib/utils";
import { MAIN_PATH, STAGE_META } from "./stages";
import { Time } from "./time";

type StageEvent = Extract<StoredEvent, { kind: "stage" }>;
type Report = { event: StageEvent; refusal: string | null };

type Step = {
  key: string;
  stage: Stage;
  event: StageEvent;
  refusal: string | null;
  state: "done" | "now" | "refused";
};

/** Every report, newest first, and the main-path stages still ahead of the current one. A refused report never becomes current. */
function steps(reports: readonly Report[]): { reported: Step[]; ahead: readonly Stage[] } {
  const now = reports.findLastIndex((r) => !r.refusal);
  const reported = reports.map(
    ({ event, refusal }, i): Step => ({
      key: event.eventId,
      stage: event.stage,
      event,
      refusal,
      state: refusal ? "refused" : i === now ? "now" : "done",
    }),
  );
  const current = now === -1 ? -1 : MAIN_PATH.indexOf(reports[now]!.event.stage);
  return { reported: reported.reverse(), ahead: current === -1 ? [] : MAIN_PATH.slice(current + 1) };
}

const DOT: Partial<Record<Stage, string>> = {
  waiting: "bg-warning ring-warning/30",
  failed: "bg-destructive ring-destructive/20",
};

/** Stages that end the job's work; nothing breathes once it gets there. */
const SETTLED: readonly Stage[] = ["waiting", "merged", "failed"];

/** The job's stage reports, newest on top. `live` makes the current stage breathe while its session works. */
export function StageTimeline({ events, live = false }: { events: readonly EventRow[]; live?: boolean }) {
  const reports = events.flatMap((row) => {
    const parsed = storedEventSchema.safeParse(row.payload);
    return parsed.success && parsed.data.kind === "stage" ? [{ event: parsed.data, refusal: row.refusal }] : [];
  });
  if (reports.length === 0) {
    return <p className="text-muted-foreground">No stage reported yet.</p>;
  }
  const { reported, ahead } = steps(reports);
  return (
    <div className="flex flex-col gap-2">
      {ahead.length > 0 && (
        <p className="text-xs text-faint">
          Up next · {ahead.map((stage) => STAGE_META[stage].label).join(" → ")}
        </p>
      )}
      <ol className="ml-1.5 flex flex-col">
        {reported.map(({ key, stage, event, refusal, state }) => {
          const now = state === "now";
          const asks = now && stage === "waiting";
          return (
            <li
              key={key}
              data-state={state}
              data-stage={stage}
              className="relative pb-3 pl-5 before:absolute before:top-3 before:-bottom-0.5 before:left-[3px] before:w-px before:bg-border last:before:hidden"
            >
              <span
                className={cn(
                  "absolute top-1 -left-px size-2.25 rounded-full bg-border",
                  state === "done" && "bg-success",
                  now && "bg-primary ring-4 ring-primary/20",
                  now && DOT[stage],
                  now && live && !SETTLED.includes(stage) && "motion-safe:animate-breathe",
                  state === "refused" && "bg-transparent ring-1 ring-destructive/60",
                )}
              />
              <div className="flex justify-between gap-2">
                <b className={cn("font-medium", state === "refused" && "text-faint", state === "done" && "text-muted-foreground", asks && "font-semibold text-warning")}>
                  {refusal ? `Refused · ${STAGE_META[stage].label}` : event.answer ? "Answer received · resumed" : STAGE_META[stage].label}
                </b>
                <span className="shrink-0 font-mono text-xs text-faint">
                  <Time date={new Date(event.at)} />
                </span>
              </div>
              {event.answer && !refusal ? (
                <blockquote className="mt-1 border-l-2 border-success/60 pl-2 whitespace-pre-wrap text-muted-foreground">
                  {event.answer}
                </blockquote>
              ) : (
                <p className={cn("mt-0.5 whitespace-pre-wrap text-muted-foreground", !now && "line-clamp-3", asks && "font-medium text-foreground")}>
                  {refusal ?? event.question ?? event.summary}
                </p>
              )}
            </li>
          );
        })}
      </ol>
    </div>
  );
}
