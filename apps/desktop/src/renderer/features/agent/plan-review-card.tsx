// ──────────────────────────────────────────────────────────
// PlanReviewCard — plan-review actions, a standalone card above the composer
// ──────────────────────────────────────────────────────────
//
// Claude's ExitPlanMode is plan REVIEW, not a permission gate. A permission
// card is a blocking Yes/No that REPLACES the composer; plan review keeps the
// composer live. So while a plan is pending we show this as its OWN card
// stacked above the (still-usable) composer on the shared dock card.
//
//   • Copy    — copy the plan markdown
//   • Reject  — deny the ExitPlanMode gate; the agent STAYS in Plan mode
//     (mirrors Claude Code's "No, keep planning") and the wait state ends
//     immediately — the explicit exit that doesn't require typing (user
//     2026-07-04: "how can I exit from this state?")
//   • Approve — allow the ExitPlanMode gate + leave Plan mode (⌘⇧↵)
//   • …and the composer below stays live: typing a follow-up refines the plan
//     (the host denies the gate + rides the follow-up as the next prompt).
//
// A third "hand off to another agent" action is intentionally omitted — Zeros
// retired the agent hand-off flow, so it would be new work; deferred.
// ──────────────────────────────────────────────────────────

import { cn } from "../../shared/ui/cn";
import { DOCK_CARD_CLS } from "./composer-shell";
import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Check, ClipboardList, Copy } from "lucide-react";

import { Button } from "@/renderer/shared/ui/primitives/button";
import { ButtonShortcut } from "@/renderer/shared/ui/primitives/kbd";
import { isInFocusedPane } from "./pane-focus";

interface PlanReviewCardProps {
  /** The plan markdown, for Copy. Null when ExitPlanMode had no body. */
  planText: string | null;
  /** Approve the plan → allow the ExitPlanMode gate + exit Plan mode. */
  onApprove: () => void;
  /** Reject the plan → deny the gate; the agent stays in Plan mode. */
  onReject: () => void;
}

export function PlanReviewCard({
  planText,
  onApprove,
  onReject,
}: PlanReviewCardProps) {
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<number | null>(null);

  const copy = useCallback(() => {
    if (!planText) return;
    void navigator.clipboard?.writeText(planText);
    setCopied(true);
    if (copyTimer.current) window.clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => setCopied(false), 1500);
  }, [planText]);

  useEffect(
    () => () => {
      if (copyTimer.current) window.clearTimeout(copyTimer.current);
    },
    [],
  );

  function handleApprovalKey(event: KeyboardEvent<HTMLDivElement>) {
    if (event.defaultPrevented || event.nativeEvent.isComposing ||
        event.metaKey === event.ctrlKey || event.altKey || !event.shiftKey || event.key !== "Enter") return;
    const card = event.currentTarget;
    const focused = card.ownerDocument.activeElement;
    if (!focused || event.target !== focused || !card.contains(focused) || !isInFocusedPane(card)) return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) onApprove();
  }

  return (
    <div
      onKeyDown={handleApprovalKey}
      className={cn(DOCK_CARD_CLS, "flex min-h-11 items-center gap-2 py-1.5 pr-2 pl-3.5")}
    >
      <ClipboardList className="text-fg2 size-3.5 shrink-0" aria-hidden="true" />
      <span className="text-fg2 min-w-0 flex-1 truncate text-xs leading-4.5">
        Plan ready for review
      </span>
      <Button
        type="button"
        variant="ghost"
        onClick={copy}
        disabled={!planText}
        className="shrink-0"
      >
        {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
        {copied ? "Copied" : "Copy"}
      </Button>
      <Button
        type="button"
        variant="ghost"
        onClick={onReject}
        className="shrink-0"
      >
        Reject
      </Button>
      <Button
        type="button"
        variant="primary"
        onClick={onApprove}
        aria-keyshortcuts="Meta+Shift+Enter Control+Shift+Enter"
        className="shrink-0"
      >
        Approve
        <ButtonShortcut keys="⌘⇧↵" />
      </Button>
    </div>
  );
}
