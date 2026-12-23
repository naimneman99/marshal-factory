"use client";

import { CheckIcon, FilePlusIcon, GitMergeIcon, MessageSquareReplyIcon, OctagonXIcon, PlayIcon, RotateCcwIcon, SendIcon, XIcon } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";
import {
  answerQuestion,
  approveMerge,
  closeJob,
  dismissJob,
  fileFollowUp,
  markBlockerDone,
  queueIssue,
  requestChanges,
  retryFailed,
  retryStop,
} from "@/app/actions/inbox";
import { Alert, AlertDescription } from "@/components/ui/alert";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Kbd } from "@/components/ui/kbd";
import { Textarea } from "@/components/ui/textarea";
import { toastManager } from "@/components/ui/toast";
import type { BacklogIssueRow } from "@/db/schema";
import type { PanelJobRow } from "@/lib/panel-jobs";
import { ownerTasks } from "@/lib/backlog";
import {
  followUpHint,
  INBOX_ACTIONS,
  MAX_FEEDBACK_CHARS,
  MAX_FOLLOW_UP_CHARS,
  MAX_RETRY_NOTE_CHARS,
  type InboxAction,
  type IssueInboxKind,
  type JobInboxKind,
} from "@/lib/inbox";
import type { InboxOutcome } from "@/lib/inbox-actions";
import { intentState, type InboxIntentKind } from "@/lib/intent-state";
import type { MergeDecision } from "@/lib/merge-decision";
import { IntentLine, useInboxIntent, useIntents } from "./intents";

/** The panel's action for each inbox intent, so another tab's request shows on the button that sent it. */
const ACTION_OF: Record<InboxIntentKind, InboxAction> = {
  approve_merge: "approve",
  request_changes: "request_changes",
  close_job: "close",
  answer: "answer",
  retry_stop: "retry_stop",
  retry_job: "retry",
  queue_issue: "queue",
  complete_blocker: "mark_done",
  archive_issue: "archive",
};

/**
 * Runs one inbox action at a time on a job or backlog issue: records it, then follows its intent in
 * the live intents feed, as every other tab does. A request still with a runner, from any tab,
 * holds the buttons; a refusal to record stays inline until the next try. Run detail's Merge
 * follows its approval the same way.
 */
export function useInboxAction(subject: string) {
  const { rows, track } = useIntents();
  const latest = useInboxIntent(subject);
  const [sending, setSending] = useState<{ action: InboxAction; intentId: string | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  // A second click can land before React re-renders the disabled button.
  const running = useRef(false);

  const state = latest && intentState(latest).status;
  const working = latest && (state === "queued" || state === "taken") ? latest : undefined;
  // Between recording the intent and the feed carrying it, the request is still this tab's.
  const recorded = sending?.intentId != null && !rows.some((r) => r.id === sending.intentId);
  const busyAction = sending && (sending.intentId === null || recorded) ? sending.action : working ? ACTION_OF[working.kind] : null;
  const busy: Busy | null = busyAction && { action: busyAction };

  async function run(action: InboxAction, send: () => Promise<InboxOutcome>, done: string, onDone?: () => void) {
    if (running.current || busy) return;
    running.current = true;
    setSending({ action, intentId: null });
    setError(null);
    try {
      const sent = await send().catch((e: unknown): InboxOutcome => ({ ok: false, message: e instanceof Error ? e.message : String(e) }));
      if (!sent.ok) {
        setSending(null);
        return setError(sent.message);
      }
      if (sent.intentId) {
        track(sent.intentId, onDone);
        setSending({ action, intentId: sent.intentId });
        return;
      }
      setSending(null);
      toastManager.add({ type: "success", title: sent.message ?? done });
      onDone?.();
    } finally {
      running.current = false;
    }
  }

  return { busy, error, latest, run };
}

type Busy = { action: InboxAction };

/** A textarea that sends with ⌘↵ and says what it sends. */
function Compose({
  label,
  description,
  placeholder,
  initial = "",
  maxLength = MAX_FEEDBACK_CHARS,
  optional = false,
  submit,
  icon,
  disabled,
  loading,
  onSend,
}: {
  label: string;
  description: string;
  placeholder: string;
  /** Text the box starts with, for the owner to edit. */
  initial?: string;
  maxLength?: number;
  /** Sends with an empty box. */
  optional?: boolean;
  submit: string;
  icon: ReactNode;
  disabled: boolean;
  loading: boolean;
  onSend: (text: string, clear: () => void) => void;
}) {
  const [text, setText] = useState(initial);
  const send = () => (optional || text.trim()) && onSend(text, () => setText(""));
  return (
    <Field className="w-full">
      <FieldLabel>{label}</FieldLabel>
      <Textarea
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder={placeholder}
        maxLength={maxLength}
        disabled={disabled}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            send();
          }
        }}
      />
      <div className="flex w-full items-center gap-3">
        <FieldDescription className="min-w-0 flex-1">{description}</FieldDescription>
        <Button size="sm" variant="outline" disabled={disabled || (!optional && !text.trim())} loading={loading} onClick={send}>
          {icon}
          {submit}
          <Kbd className="ms-1 hidden sm:inline-flex">⌘↵</Kbd>
        </Button>
      </div>
    </Field>
  );
}

function ApproveButton({ job, headSha, disabled, loading, onApprove }: { job: PanelJobRow; headSha: string | null; disabled: boolean; loading: boolean; onApprove: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <AlertDialog open={open} onOpenChange={setOpen}>
      <AlertDialogTrigger disabled={disabled} render={<Button size="sm" loading={loading} />}>
        <GitMergeIcon data-icon="inline-start" />
        Approve and merge
      </AlertDialogTrigger>
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>Approve and merge this pull request?</AlertDialogTitle>
          <AlertDialogDescription render={<div />} className="flex flex-col gap-1.5">
            <span className="font-medium text-foreground">{job.title}</span>
            <span>
              The factory merges {headSha ? <span className="font-mono">{headSha.slice(0, 7)}</span> : "the latest commit"} into{" "}
              <span className="font-mono">{job.repo}</span> the way it merges on its own, then watches main. A newer push, a red or running check, a conflict, or
              GitHub refusing the merge still stops it.
            </span>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" />}>Cancel</AlertDialogClose>
          <Button
            onClick={() => {
              setOpen(false);
              onApprove();
            }}
          >
            Approve and merge
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}

function CloseButton({ job, kind, disabled, loading, onClose }: { job: PanelJobRow; kind: JobInboxKind; disabled: boolean; loading: boolean; onClose: (reason: string) => void }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const failing = kind !== "failed";
  return (
    <AlertDialog open={open} onOpenChange={setOpen}>
      <AlertDialogTrigger disabled={disabled} render={<Button size="sm" variant="destructive-outline" loading={loading} />}>
        <XIcon data-icon="inline-start" />
        Close
      </AlertDialogTrigger>
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>Close {job.key}?</AlertDialogTitle>
          <AlertDialogDescription>
            {kind === "brief"
              ? "Marks the job failed without launching it. Adding the factory label again retries it as a new attempt."
              : failing
                ? "Closes the pull request without merging, stops the agent and marks the job failed. Adding the factory label again retries it as a new attempt."
                : "Closes the pull request if it is still open and takes the job out of the inbox."}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <div className="px-6 pb-6">
          <Field>
            <FieldLabel>Reason (optional)</FieldLabel>
            <Textarea value={reason} onChange={(e) => setReason(e.target.value)} maxLength={2000} placeholder="Why it's closed, for the job's history" />
          </Field>
        </div>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" />}>Cancel</AlertDialogClose>
          <Button
            variant="destructive"
            onClick={() => {
              setOpen(false);
              onClose(reason);
            }}
          >
            Close the job
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}

/** The actions an inbox item offers, each recorded for the job's runner. */
export function InboxActions({
  job,
  kind,
  decision,
  headSha,
  reviewReady,
}: {
  job: PanelJobRow;
  kind: JobInboxKind;
  decision: MergeDecision | null;
  headSha: string | null;
  reviewReady: boolean;
}) {
  const { busy, error, latest, run } = useInboxAction(job.id);
  const actions: readonly InboxAction[] = INBOX_ACTIONS[kind];
  const has = (a: InboxAction) => actions.includes(a);
  const disabled = busy !== null;
  const loading = (a: InboxAction) => busy?.action === a;
  const requestId = () => crypto.randomUUID();

  const buttons = (
    <div className="flex flex-wrap items-center gap-2">
      {has("approve") && (
        <ApproveButton
          job={job}
          headSha={headSha}
          disabled={disabled || !reviewReady}
          loading={loading("approve")}
          onApprove={() => void run("approve", () => approveMerge(job.id, requestId(), headSha), "Merged.")}
        />
      )}
      {has("close") && (
        <CloseButton job={job} kind={kind} disabled={disabled} loading={loading("close")} onClose={(reason) => void run("close", () => closeJob(job.id, requestId(), reason), "Closed.")} />
      )}
      {has("retry_stop") && (
        <Button size="sm" variant="outline" disabled={disabled} loading={loading("retry_stop")} onClick={() => void run("retry_stop", () => retryStop(job.id, requestId()), "Interrupting again.")}>
          <OctagonXIcon data-icon="inline-start" />
          Retry stop
        </Button>
      )}
      {has("dismiss") && (
        <Button size="sm" variant="ghost" disabled={disabled} loading={loading("dismiss")} onClick={() => void run("dismiss", () => dismissJob(job.id), "Dismissed from the inbox.")}>
          Dismiss
        </Button>
      )}
    </div>
  );

  return (
    <div className="flex flex-col gap-3">
      {has("answer") && (
        <Compose
          label="Your answer"
          description="Posted on the issue as your reply; the agent resumes with it."
          placeholder="Answer the question"
          submit="Send answer"
          icon={<SendIcon data-icon="inline-start" />}
          disabled={disabled}
          loading={loading("answer")}
          onSend={(text, clear) => void run("answer", () => answerQuestion(job.id, requestId(), text), "Answer sent.", clear)}
        />
      )}
      {has("request_changes") && (
        <Compose
          label="Request changes"
          description="Sent to the agent, which updates the same branch and PR."
          placeholder="What should change"
          submit="Request changes"
          icon={<MessageSquareReplyIcon data-icon="inline-start" />}
          disabled={disabled}
          loading={loading("request_changes")}
          onSend={(text, clear) => void run("request_changes", () => requestChanges(job.id, requestId(), text), "Sent to the agent.", clear)}
        />
      )}
      {has("retry") && (
        <Compose
          label="Retry"
          description="Starts a new attempt on a new branch, as adding the factory label again would. A note goes to the agent and onto the issue."
          placeholder="A note for the next attempt (optional)"
          maxLength={MAX_RETRY_NOTE_CHARS}
          optional
          submit="Retry"
          icon={<RotateCcwIcon data-icon="inline-start" />}
          disabled={disabled}
          loading={loading("retry")}
          onSend={(text, clear) => void run("retry", () => retryFailed(job.id, requestId(), text), "Retry queued.", clear)}
        />
      )}
      {has("follow_up") && (
        <Compose
          label="File a follow-up"
          description="Filed as a new issue with the failed checks, the merged PR and why the revert failed; the factory picks it up as a new job."
          placeholder="What the fix should do"
          initial={followUpHint(job, decision)}
          maxLength={MAX_FOLLOW_UP_CHARS}
          submit="File a follow-up"
          icon={<FilePlusIcon data-icon="inline-start" />}
          disabled={disabled}
          loading={loading("follow_up")}
          onSend={(text, clear) => void run("follow_up", () => fileFollowUp(job.id, requestId(), text), "Filed the follow-up.", clear)}
        />
      )}
      {buttons}
      <IntentLine row={latest} />
      {error && (
        <Alert variant="error">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
    </div>
  );
}

/** Queue on an issue ready to start, or Mark done on each owner task blocking it; any runner carries them out. */
export function IssueActions({ issue, kind }: { issue: BacklogIssueRow; kind: IssueInboxKind }) {
  const { busy, error, latest, run } = useInboxAction(issue.id);
  const [marking, setMarking] = useState<string | null>(null);
  const disabled = busy !== null;
  const requestId = () => crypto.randomUUID();
  return (
    <div className="flex flex-col gap-3">
      {kind === "ready" && (
        <div className="flex items-center gap-3">
          <p className="min-w-0 flex-1 text-xs text-muted-foreground">Moves it to Todo with the factory label, as adding the label in Linear would.</p>
          <Button size="sm" disabled={disabled} loading={busy?.action === "queue"} onClick={() => void run("queue", () => queueIssue(issue.id, requestId()), "Queued.")}>
            <PlayIcon data-icon="inline-start" />
            Queue
          </Button>
        </div>
      )}
      {kind === "needs_you" && (
        <ul aria-label="Your tasks" className="flex flex-col gap-2">
          {ownerTasks(issue.blockers).map((task) => (
            <li key={task.externalId} className="flex min-w-0 items-center gap-3">
              <span className="min-w-0 flex-1 truncate">
                <span className="font-mono text-xs text-muted-foreground">{task.key}</span> {task.title}
                {task.assignee?.name && <span className="text-xs text-muted-foreground"> · {task.assignee.name}</span>}
              </span>
              <Button
                size="sm"
                variant="outline"
                disabled={disabled}
                loading={busy?.action === "mark_done" && marking === task.externalId}
                onClick={() => {
                  setMarking(task.externalId);
                  void run("mark_done", () => markBlockerDone(issue.id, task.externalId, requestId()), "Marked done.");
                }}
              >
                <CheckIcon data-icon="inline-start" />
                Mark done
              </Button>
            </li>
          ))}
        </ul>
      )}
      <IntentLine row={latest} />
      {error && (
        <Alert variant="error">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
    </div>
  );
}
