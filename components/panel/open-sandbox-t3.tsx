"use client";

import { CheckIcon, CopyIcon, ExternalLinkIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { requestT3Pairing, takeT3Pairing } from "@/app/actions/open-t3";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { intentState, isOpen } from "@/lib/intent-state";
import type { JobId } from "@/lib/sources/shapes";
import { useIntents } from "./intents";

type View =
  | { kind: "asking"; intentId: string | null }
  | { kind: "ready"; pairUrl: string }
  | { kind: "failed"; message: string };

/**
 * Asks the job's runner for a one-time pairing link to the T3 in its sandbox and shows it once.
 * The live intents feed says when the runner has answered, never the link itself: the dialog then
 * takes it once. The link lives only in this dialog's state; closing the dialog drops it.
 * Returns the dialog and what opens it, so a button or a menu item can.
 */
export function useSandboxT3(jobId: JobId) {
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<View>({ kind: "asking", intentId: null });
  const [copied, setCopied] = useState(false);
  const { rows, machineName } = useIntents();
  // Bumped on every open and close, so an answer from an earlier open stops writing state.
  const round = useRef(0);

  async function ask(mine: number) {
    const asked = await requestT3Pairing(jobId).catch((error: unknown) => ({ ok: false as const, message: String(error) }));
    if (round.current !== mine) return;
    setView(asked.ok ? { kind: "asking", intentId: asked.intentId } : { kind: "failed", message: asked.message });
  }

  const intentId = view.kind === "asking" ? view.intentId : null;
  const row = intentId === null ? undefined : rows.find((r) => r.id === intentId);
  const answered = row !== undefined && !isOpen(row);
  useEffect(() => {
    if (!answered || intentId === null) return;
    const mine = round.current;
    void takeT3Pairing(intentId)
      .catch((error: unknown) => ({ status: "failed" as const, message: String(error) }))
      .then((taken) => {
        if (round.current !== mine) return;
        switch (taken.status) {
          case "pending":
            return;
          case "ready":
            return setView({ kind: "ready", pairUrl: taken.pairUrl });
          case "failed":
            return setView({ kind: "failed", message: taken.message });
          default: {
            const unhandled: never = taken;
            throw new Error(`unknown pairing status ${JSON.stringify(unhandled)}`);
          }
        }
      });
  }, [answered, intentId]);
  const state = row && intentState(row);

  const change = (next: boolean) => {
    round.current++;
    setOpen(next);
    setCopied(false);
    setView({ kind: "asking", intentId: null });
    if (next) void ask(round.current);
  };

  const copy = async (pairUrl: string) => {
    await navigator.clipboard.writeText(pairUrl);
    setCopied(true);
  };

  const dialog = (
    <Dialog open={open} onOpenChange={change}>
      <DialogPopup className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Open the sandbox in T3</DialogTitle>
          <DialogDescription>
            {view.kind === "ready"
              ? "Paste this link into T3 → Add environment. It works once and expires in 15 minutes."
              : "The job runs in a cloud sandbox, so T3 on your Mac connects to it with a one-time pairing link."}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {view.kind === "asking" && (
            <p className="flex items-center gap-2 text-muted-foreground">
              <Spinner />
              {state?.status === "taken"
                ? `${machineName(state.machineId)} is making a pairing link…`
                : row
                  ? "Queued. The job's runner answers once it finishes its current step."
                  : "Asking the runner for a pairing link…"}
            </p>
          )}
          {view.kind === "ready" && (
            <div className="flex gap-2">
              <Input readOnly value={view.pairUrl} aria-label="Pairing link" className="font-mono text-xs" onFocus={(e) => e.currentTarget.select()} />
              <Button variant="outline" size="icon" aria-label="Copy pairing link" onClick={() => void copy(view.pairUrl)}>
                {copied ? <CheckIcon /> : <CopyIcon />}
              </Button>
            </div>
          )}
          {view.kind === "failed" && (
            <p role="alert" className="text-muted-foreground">
              {view.message}
            </p>
          )}
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" />}>Close</DialogClose>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
  return { open: () => change(true), dialog };
}

export function OpenSandboxT3({ jobId, className }: { jobId: JobId; className?: string }) {
  const t3 = useSandboxT3(jobId);
  return (
    <>
      <Button variant="outline" size="sm" className={className} onClick={t3.open}>
        Open in T3
        <ExternalLinkIcon data-icon="inline-end" />
      </Button>
      {t3.dialog}
    </>
  );
}
