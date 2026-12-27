// ──────────────────────────────────────────────────────────
// ExitPlanModeCard — the plan, rendered in the transcript
// ──────────────────────────────────────────────────────────
//
// Claude's `ExitPlanMode` tool is the agent's signal "I've drafted a plan;
// review it." It's a permission-gated tool, so a permission request arrives
// alongside the tool_call.
//
// Plan review is NOT a permission card. A permission card is a blocking Yes/No
// that REPLACES the composer; plan review keeps the composer live so the user
// can Approve, Copy, or type a follow-up to refine the plan (see
// <PlanReviewCard>, a standalone card above the composer while a plan pends).
//
// So this card DISPLAYS the plan markdown + a status header. Approve and
// follow-up live in the composer bar; the row keeps Copy and the new-chat
// hand-off, so an approved plan can still be reused.
//
// Rendered on EventRow, like QuestionRecordCard: the 12px icon cell, the 14px
// fg1 label tier and the
// left-edge alignment must match every other tool row — the plan header had
// its own ToolHeader chrome (16px icon, font-medium, indented 8px) and read
// as a different surface.
//
// The registry requires a plan body for both Claude's ExitPlanMode and Cursor's
// createPlan. A Codex permission escalation follows the generic tool path.
// ──────────────────────────────────────────────────────────

import { memo, useEffect, useMemo, useRef, useState } from "react";
import { Check, CircleX, ClipboardList, Copy, MessageSquarePlus } from "lucide-react";

import { Button } from "@/renderer/shared/ui/primitives/button";

import { ZerosSpinner } from "@/renderer/shared/ui/loading";

import type { Renderer } from "./types";
import type { AgentToolMessage } from "../use-agent-session";
import { renderMarkdown } from "../markdown";
import { LocalLinkHtml } from "../local-links/text";
import { isCursorPlan, readPlan } from "./plan-body";
import { EventRow, type EventMeta } from "./event-row";

type ExitPlanStatus = "pending" | "approved" | "rejected" | "dismissed";

const planDismissal = ({ rawOutput }: AgentToolMessage) => rawOutput && typeof rawOutput === "object" && "zerosInputDismissal" in rawOutput &&
  typeof rawOutput.zerosInputDismissal === "string" ? rawOutput.zerosInputDismissal : undefined;

/** `asking`: its permission request still waits for the person. */
function planStatus(tool: AgentToolMessage, asking: boolean): ExitPlanStatus {
  if (planDismissal(tool)) return "dismissed";
  if (asking) return "pending";
  return tool.status === "completed" ? "approved" : tool.status === "failed" ? "rejected" : "pending";
}

export function planRowLabel(tool: AgentToolMessage, asking = false): string {
  if (isCursorPlan(tool)) return tool.status === "completed" ? "Plan created" : tool.status === "failed" ? "Plan creation failed" : "Creating plan";
  const status = planStatus(tool, asking);
  return status === "pending" ? "Plan ready for review" : status === "approved" ? "Plan approved" : status === "dismissed" ? "Plan dismissed" : "Plan rejected";
}

/** Copy and the new-chat hand-off under the plan body. */
export function PlanRowActions({ planText, onImplementInNewChat }: {
  planText: string;
  onImplementInNewChat?: (planText: string) => void;
}) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | null>(null);
  useEffect(() => () => {
    if (timer.current) window.clearTimeout(timer.current);
  }, []);
  const copy = () => {
    void navigator.clipboard?.writeText(planText).then(() => {
      setCopied(true);
      if (timer.current) window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setCopied(false), 1500);
    }, () => {});
  };
  return (
    <div data-plan-row-actions="" data-find-skip="" className="flex items-center gap-1 px-1.5 pb-1">
      <Button type="button" variant="ghost" size="compact" onClick={copy}>
        {copied ? <Check /> : <Copy />}
        {copied ? "Copied" : "Copy"}
      </Button>
      {onImplementInNewChat && (
        <Button type="button" variant="ghost" size="compact" onClick={() => onImplementInNewChat(planText)}>
          <MessageSquarePlus />
          Implement in new chat
        </Button>
      )}
    </div>
  );
}

export const ExitPlanModeCard: Renderer<AgentToolMessage> = memo(
  function ExitPlanModeCard({ message, ctx }) {
    const tool = message;
    const cursor = isCursorPlan(tool);
    const dismissal = planDismissal(tool);
    const planText = readPlan(tool.rawInput);
    const planHtml = useMemo(
      () => (planText ? renderMarkdown(planText, { workspaceImages: true }) : null),
      [planText],
    );

    // Match a permission request to this tool → drives the "ready for review"
    // vs "approved / rejected" header. The ACTIONS live in <PlanReviewCard>.
    // The request holds the VENDOR's tool-use id = this row's nativeToolCallId
    // (Claude mints its own uuid for toolCallId) — match both, same as the
    // question record + EventStripe.
    const permId = ctx.pendingPermission?.request.toolCall.toolCallId;
    const pending =
      !!permId &&
      (permId === tool.toolCallId || permId === tool.nativeToolCallId);

    const status = planStatus(tool, pending);

    const meta: EventMeta = {
      Icon: ClipboardList,
      label: planRowLabel(tool, pending),
      expandable: true,
    };

    // Trailing status: awaiting-review spinner / rejected ✕. No green ✓ on an
    // approved plan (per design) — the "Plan approved" label already conveys it.
    const trailing =
      status === "pending" ? cursor && ctx.offline ? undefined : (
        <ZerosSpinner
          size={12}
          label={cursor ? "Creating plan" : "Awaiting review"}
          className="shrink-0"
        />
      ) : status === "rejected" || status === "dismissed" ? (
        <CircleX
          aria-label={status === "dismissed" ? "Dismissed" : "Rejected"}
          className={status === "dismissed" ? "size-3 shrink-0 text-fg3" : "size-3 shrink-0 text-red-text"}
        />
      ) : undefined;

    // The plan body renders FLAT — no bg3/40 detail box (user 2026-07-04:
    // "no bg, only for this tool call's expand view"). Unlike shell output,
    // the plan is the turn's focal document; it reads as answer markdown,
    // with the detail card's 12px sides so it never touches the border.
    const detail = planHtml ? (
      <LocalLinkHtml
        className="zeros-agent-md zeros-agent-md--document text-fg1 px-3 py-2.5 text-reading"
        html={planHtml}
        workspaceCwd={ctx.attachmentCwd}
        workspaceActive={ctx.attachmentImagesActive}
      />
    ) : (
      <div data-find-skip="" className="text-fg2 px-3 py-2.5 text-xs leading-4.5">
        (the agent invoked ExitPlanMode without a plan body)
      </div>
    );

    return (
      <EventRow
        message={message}
        ctx={ctx}
        meta={meta}
        detail={<>
          {dismissal ? <div data-find-skip="" className="text-fg3 mb-2 text-xs">{dismissal}</div> : null}
          {detail}
          {planText && (!cursor || tool.status === "completed") && (
            <PlanRowActions planText={planText}
              onImplementInNewChat={status === "pending" || status === "approved" ? ctx.implementPlanInNewChat : undefined} />
          )}
        </>}
        trailingNode={trailing}
        // Rejection is DELIVERED via a deny tool_result (a transport detail,
        // same as the question record) — never tint the plan row red.
        toneOverride="ok"
        // The plan is the turn's focal document — start expanded.
        defaultOpen
      />
    );
  },
);
