"use client";

import { ArchiveIcon, BookmarkCheckIcon, CheckIcon, ChevronDownIcon, NewspaperIcon } from "lucide-react";
import { useState, useTransition } from "react";
import { archiveSuggested, keepSuggested, seeDigest } from "@/app/actions/inbox";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { toastManager } from "@/components/ui/toast";
import type { DigestRow } from "@/db/schema";
import type { DigestBrief, DigestFacts, FlagName } from "@/lib/digest";
import { archiveSubject } from "@/lib/intent-feed";
import { inboxOutcome } from "@/lib/intent-state";
import { cn } from "@/lib/utils";
import { useInboxAction } from "./inbox-actions";
import { IntentLine } from "./intents";
import { useFeed, type Feed } from "./sealed";
import { ShortTime } from "./time";

const FLAG_WORDS: Record<FlagName, string> = {
  waitingOnOwner: "waiting on you",
  inProgressWithoutJob: "in progress without a job",
  factoryLabelOnOwnerTask: "factory label on an owner task",
  staleBacklog: "stale in backlog",
  closedWithOpenPr: "closed with an open PR",
  mergedWithOpenIssue: "merged with the issue open",
  maybeSuperseded: "maybe superseded",
};

/** The latest digest on top of the inbox, followed live; the next digest replaces it. */
export function DigestCard({ feed }: { feed: Feed<DigestRow> }) {
  const { rows } = useFeed(feed, "/api/live/digest");
  const digest = rows[0];
  // Keyed by the digest, so a new one opens expanded whatever the last one was.
  return digest ? <Digest key={digest.id} digest={digest} /> : null;
}

function Digest({ digest }: { digest: DigestRow }) {
  const [expanded, setExpanded] = useState(false);
  const [pending, startSeen] = useTransition();
  const [hidden, setHidden] = useState(false);
  const seen = digest.seen_at !== null || hidden;
  const at = new Date(digest.at);
  const { narrative } = digest;
  const headline = narrative?.status === "written" ? narrative.brief.headline : flagSummary(digest.facts);

  if (seen && !expanded) {
    return (
      <button
        type="button"
        onClick={() => setExpanded(true)}
        aria-label="Open the digest"
        className="flex h-9 w-full items-center gap-3 border-b px-4 text-left text-muted-foreground transition-colors hover:bg-accent/60 @3xl:px-5"
      >
        <NewspaperIcon className="size-3.5 shrink-0" />
        <span className="shrink-0 text-xs font-medium">Digest</span>
        <span className="min-w-0 flex-1 truncate">{headline}</span>
        <span className="shrink-0 text-xs tabular-nums">
          <ShortTime date={at} />
        </span>
        <ChevronDownIcon className="size-3.5 shrink-0" />
      </button>
    );
  }

  const seeIt = () =>
    startSeen(async () => {
      const outcome = await seeDigest(digest.id).catch((e: unknown) => ({ ok: false as const, message: e instanceof Error ? e.message : String(e) }));
      if (!outcome.ok) return void toastManager.add({ type: "error", title: outcome.message });
      setHidden(true);
      setExpanded(false);
    });

  return (
    <section aria-label="Digest" className="flex flex-col gap-3 border-b bg-card px-4 py-3.5 @3xl:px-5">
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        <NewspaperIcon className="size-3.5" />
        <span className="font-medium">Digest</span>
        <span className="tabular-nums">
          <ShortTime date={at} />
        </span>
        <span className="ml-auto">
          {seen ? (
            <Button variant="ghost" size="sm" onClick={() => setExpanded(false)}>
              Collapse
            </Button>
          ) : (
            <Button variant="outline" size="sm" loading={pending} onClick={seeIt}>
              <CheckIcon data-icon="inline-start" />
              Seen
            </Button>
          )}
        </span>
      </div>
      <p className="font-medium">{headline}</p>
      {narrative?.status === "written" ? (
        <Brief brief={narrative.brief} facts={digest.facts} digestId={digest.id} kept={digest.kept} />
      ) : (
        <p className="text-xs text-muted-foreground">
          {narrative ? `Facts only: ${narrative.reason}` : "The brief is still being written."}
        </p>
      )}
    </section>
  );
}

/** The flags' counts, for a digest with no brief. */
function flagSummary(facts: DigestFacts) {
  const raised = (Object.entries(facts.counts) as [FlagName, number][]).filter(([, n]) => n > 0);
  if (raised.length === 0) return `${facts.issues.length} open issues, nothing drifting.`;
  return raised.map(([flag, n]) => `${n} ${FLAG_WORDS[flag]}`).join(" · ");
}

function Brief({ brief, facts, digestId, kept }: { brief: DigestBrief; facts: DigestFacts; digestId: string; kept: DigestRow["kept"] }) {
  const lists = [
    ["Moved", brief.moved],
    ["Waiting on you", brief.waitingOnYou],
    ["Headed", brief.headed],
  ] as const;
  return (
    <div className="flex flex-col gap-3">
      {lists.map(([title, lines]) =>
        lines.length === 0 ? null : (
          <div key={title} className="flex flex-col gap-1">
            <h3 className="text-xs font-medium text-muted-foreground">{title}</h3>
            <ul className="list-disc pl-4">
              {lines.map((line, i) => (
                <li key={i}>{line}</li>
              ))}
            </ul>
          </div>
        ),
      )}
      {brief.archive.length > 0 && (
        <div className="flex flex-col gap-1">
          <h3 className="text-xs font-medium text-muted-foreground">Suggested to archive</h3>
          <ul aria-label="Suggested to archive" className="flex flex-col divide-y">
            {brief.archive.map((a) => (
              <Suggestion key={a.issue} digestId={digestId} suggestion={a} url={facts.issues.find((i) => i.key === a.issue)?.url} kept={a.issue in kept} />
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function Suggestion({ digestId, suggestion, url, kept }: { digestId: string; suggestion: DigestBrief["archive"][number]; url: string | undefined; kept: boolean }) {
  const { issue, reason, kind } = suggestion;
  const { busy, error, latest, run } = useInboxAction(archiveSubject(issue));
  const archived = latest !== undefined && inboxOutcome(latest).status === "done";
  const decided = kept || archived;
  return (
    <li className="flex flex-col gap-1.5 py-2">
      <div className="flex min-w-0 items-center gap-3">
        <span className="min-w-0 flex-1">
          {url ? (
            <a href={url} target="_blank" rel="noreferrer" className="font-mono text-xs underline-offset-2 hover:underline">
              {issue}
            </a>
          ) : (
            <span className="font-mono text-xs">{issue}</span>
          )}{" "}
          <Badge variant="outline" className="rounded-md font-normal">
            {kind}
          </Badge>
          <span className={cn("block text-muted-foreground", decided && "line-through")}>{reason}</span>
        </span>
        {kept ? (
          <span className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
            <BookmarkCheckIcon className="size-3.5" />
            Kept
          </span>
        ) : (
          !archived && (
            <span className="flex shrink-0 gap-2">
              <Button
                size="sm"
                variant="destructive-outline"
                disabled={busy !== null}
                loading={busy?.action === "archive"}
                onClick={() => void run("archive", () => archiveSuggested(digestId, issue, crypto.randomUUID()), "Archived.")}
              >
                <ArchiveIcon data-icon="inline-start" />
                Archive
              </Button>
              <Button size="sm" variant="outline" disabled={busy !== null} loading={busy?.action === "keep"} onClick={() => void run("keep", () => keepSuggested(digestId, issue), "Kept.")}>
                Keep
              </Button>
            </span>
          )
        )}
      </div>
      {!kept && <IntentLine row={latest} />}
      {error && (
        <Alert variant="error">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
    </li>
  );
}
