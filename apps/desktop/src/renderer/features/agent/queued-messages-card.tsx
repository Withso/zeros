// ──────────────────────────────────────────────────────────
// QueuedMessagesCard — pending sends, docked above the composer
// ──────────────────────────────────────────────────────────
//
// Messages typed while a turn is in flight queue up here (they no longer
// render as greyed bubbles in the transcript — the queue redesign lifted
// them out of the reading flow). The card tucks under the composer's top edge:
//
//   ┌───────────────────────────────────────────┐
//   │ 2 queued messages                       ⌄ │   header (click = collapse)
//   │ ┌───────────────────────────────────────┐ │
//   │ │ helloo                        ✎  🗑  ↑ │ │   hover/selected row actions
//   │ └───────────────────────────────────────┘ │
//   │   hi there                                │
//   │ ────────────────────────────────────────  │
//   │ [↑↓] navigate                             │   footer shortcut hints
//   └───────────────╔═══════════════════════════╧═══╗
//                   ║  composer…                    ║
//
// Actions per row: Edit (loads the message into the composer — see
// agent-chat's "Editing queued message" mode), Delete, and Send now. Send
// now STEERS the running turn for Claude, Codex and Cursor. For a harness
// without steering the arrow is disabled with an explanatory
// tooltip. While the chat is idle (queue parked behind an edit), Send now
// is a plain out-of-order flush and is always allowed.
//
// Keyboard: ↑ from the composer's first line walks up into the list; ↑/↓
// move the selection; ↵ edits; ⌘↵ sends now; ⌫ deletes; Esc returns to the
// composer. The composer keeps DOM focus the whole time — the selection is
// virtual, so typing any character drops back into the draft.
// ──────────────────────────────────────────────────────────

import { Kbd } from "../../shared/ui/primitives/kbd";
import { DOCK_CARD_CLS } from "./composer-shell";
import { memo, type ReactNode } from "react";
import {
  ArrowUp,
  Check,
  ChevronDown,
  ChevronUp,
  Paperclip,
  Pencil,
  Trash2,
} from "lucide-react";

import { cn } from "@/renderer/shared/ui/cn";
import { formatElapsed } from "@/renderer/shared/ui/loading/live-duration";
import { Button, Tooltip, TooltipProvider } from "@/renderer/shared/ui/primitives";
import { useVisibleClock } from "../../state/use-visible-clock";
import type { AgentTextMessage } from "./use-agent-session";
import { isPrAutoAction } from "./auto-action";
import type { QueuePauseReason } from "./send-queue";

const PAUSED_LABEL: Record<QueuePauseReason, string> = {
  stop: "Paused after Stop",
  reload: "Paused after reload",
  reconnect: "Paused after reconnect",
  "send-failed": "Paused, send failed",
  "turn-failed": "Paused, turn failed",
  unconfirmed: "Paused, delivery unconfirmed",
};

export interface QueuedMessagesCardProps {
  /** Still-pending queued sends, FIFO (oldest first — send order). */
  messages: AgentTextMessage[];
  /** Row highlighted by ↑/↓ navigation (also set by hover-independent
   *  clicks). null = composer has the virtual focus. */
  selectedId: string | null;
  /** Row currently loaded into the composer for editing. */
  editingId: string | null;
  collapsed: boolean;
  onToggleCollapsed: () => void;
  onSelect: (id: string | null) => void;
  onEdit: (id: string) => void;
  /** Save the in-progress composer edit (tick icon on the editing row). */
  onSaveEdit: () => void;
  /** True while the composer edit is empty — the tick can't save nothing. */
  saveDisabled: boolean;
  onDelete: (id: string) => void;
  onSendNow: (id: string) => void;
  /** Whether the agent can steer a RUNNING turn (agentCapabilities.steering). */
  steeringSupported: boolean | undefined;
  /** True while a turn is in flight — gates send-now on steering support.
   *  While idle, send-now is a plain flush and is always allowed. */
  streaming: boolean;
  mayReplaceBackgroundProcess?: boolean;
  paused?: boolean;
  pauseReason?: QueuePauseReason;
  /** Cloud readiness uses the existing editable queue; Local defaults match. */
  waiting?: boolean;
  /** The queue owns the single persistent reason and explicit Retry action. */
  notSent?: boolean;
  statusMessage?: string;
  /** Workspace-start display origin, separate from an accepted turn's clock. */
  statusStartedAt?: number;
  active?: boolean;
  onReconnect?: () => void;
  /** Name for a provider without mid-turn steering. */
  agentName: string;
}

export const QueuedMessagesCard = memo(function QueuedMessagesCard({
  messages,
  selectedId,
  editingId,
  collapsed,
  onToggleCollapsed,
  onSelect,
  onEdit,
  onSaveEdit,
  saveDisabled,
  onDelete,
  onSendNow,
  steeringSupported,
  streaming,
  mayReplaceBackgroundProcess = false,
  paused = false,
  pauseReason,
  waiting = false,
  notSent = false,
  statusMessage,
  statusStartedAt,
  active = true,
  onReconnect,
  agentName,
}: QueuedMessagesCardProps) {
  if (messages.length === 0) return null;
  const editing = editingId != null;
  const sendBlocked = waiting || streaming && !steeringSupported;
  const sendLabel = waiting ? "Waiting for agent" : sendBlocked
    ? steeringSupported === false
      ? `${agentName} doesn't support mid-turn steering`
      : "Checking steering support"
    : mayReplaceBackgroundProcess ? "Send now (may restart the agent and stop background tasks)" : "Send now";

  return (
    // A separate dock card above the composer; pb-1.5 keeps the footer clear
    // of the hidden strip.
    <TooltipProvider>
      <div data-queued-messages data-turn-failure-card={notSent || undefined} className={cn(DOCK_CARD_CLS, "relative flex flex-col pb-1.5")}>
        <div className="flex items-center gap-2 pr-3.5">
        <button
          type="button"
          onClick={onToggleCollapsed}
          aria-expanded={!collapsed}
          className="text-fg2 hover:text-fg1 flex min-w-0 flex-1 items-center justify-between gap-2 px-3.5 py-2.5 text-left text-sm transition-colors"
        >
          <span>
            {waiting ? "Waiting for agent" : notSent ? "Not sent" : <>
              <span className="whitespace-nowrap">{`${messages.length} queued message${messages.length === 1 ? "" : "s"}`}</span>
              {paused && <>{" · "}<span className="whitespace-nowrap">{(pauseReason && PAUSED_LABEL[pauseReason]) ?? "Paused"}</span></>}
            </>}
          </span>
          {collapsed ? (
            <ChevronUp size={16} aria-hidden="true" />
          ) : (
            <ChevronDown size={16} aria-hidden="true" />
          )}
        </button>
          {onReconnect && <Button variant="ghost" size="compact" onClick={onReconnect}>Reconnect</Button>}
        </div>
        {statusMessage && <div role="status" className="text-fg3 px-3.5 pb-2 text-xs">
          {statusMessage}
          {statusStartedAt !== undefined && <> · <QueueWaitElapsed startedAt={statusStartedAt} active={active} /></>}
        </div>}
        {!collapsed && messages.length > 0 && (
          <>
            <div className="border-border1 flex flex-col gap-0.5 border-t px-1.5 py-1.5">
              {messages.map((m) => {
                const isEditing = m.id === editingId;
                const isSelected = m.id === selectedId || isEditing;
                const forwarded = isPrAutoAction(m.autoAction) ? m.segments?.map(segment =>
                  segment.type === "text" ? segment.text : segment.type === "mention" ? segment.label : ` ${segment.name} `
                ).join("").replace(/\s+/g, " ").trim() : undefined;
                return (
                  <div
                    key={m.id}
                    data-queued-id={m.id}
                    onClick={() => onSelect(m.id)}
                    className={cn(
                      "group/qrow flex cursor-default items-center gap-2 rounded-md px-2.5 py-2",
                      isEditing
                        ? "border-border2 bg-bg2 border"
                        : isSelected
                          ? "bg-bg2-hover"
                          : "hover:bg-bg2-hover",
                    )}
                  >
                    <Tooltip label={forwarded ? `${m.text} · ${forwarded}` : m.text}>
                      <span className="min-w-0 flex-1 select-text">
                        <span className="text-fg1 block truncate text-sm">{m.text}</span>
                        {forwarded && <span className="text-fg2 block truncate text-xs">{forwarded}</span>}
                      </span>
                    </Tooltip>
                    {m.attachments && m.attachments.length > 0 && (
                      <Tooltip
                        label={`${m.attachments.length} attachment${m.attachments.length === 1 ? "" : "s"}`}
                      >
                        <span className="text-fg2 flex shrink-0 items-center gap-0.5 text-xs tabular-nums">
                          <Paperclip size={12} aria-hidden="true" />
                          {m.attachments.length}
                        </span>
                      </Tooltip>
                    )}
                    <div
                      className={cn(
                        "flex shrink-0 items-center gap-0.5",
                        isSelected || notSent
                          ? "opacity-100"
                          : "opacity-0 group-hover/qrow:opacity-100",
                      )}
                      // Row-click selects; the buttons act on their own row —
                      // don't let the bubble re-select mid-action.
                      onClick={(e) => e.stopPropagation()}
                    >
                      {isEditing ? (
                        <RowAction
                          label="Save"
                          onClick={onSaveEdit}
                          disabled={saveDisabled}
                        >
                          <Check size={14} aria-hidden="true" />
                        </RowAction>
                      ) : (
                        <RowAction
                          label="Edit"
                          onClick={() => onEdit(m.id)}
                          disabled={editing || m.queuedEditable === false || !!m.queuedDelivery}
                        >
                          <Pencil size={14} aria-hidden="true" />
                        </RowAction>
                      )}
                      <RowAction
                        label={notSent ? "Remove" : "Delete"}
                        destructive
                        onClick={() => onDelete(m.id)}
                        disabled={!!m.queuedDelivery}
                      >
                        <Trash2 size={14} aria-hidden="true" />
                      </RowAction>
                      {notSent && !m.queuedDelivery ? (
                        <Button variant="ghost" size="compact" onClick={() => onSendNow(m.id)} disabled={sendBlocked}>Retry</Button>
                      ) : (
                        <RowAction
                          label={m.queuedDelivery === "sending" ? "Sending…" : m.queuedDelivery === "unconfirmed" ? "Retry delivery" : sendLabel}
                          onClick={() => onSendNow(m.id)}
                          disabled={sendBlocked || m.queuedDelivery === "sending"}
                        >
                          <ArrowUp size={14} aria-hidden="true" />
                        </RowAction>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
            <div className="border-border1 text-fg2 flex items-center gap-3 border-t px-3.5 py-2 text-xs">
              {editing ? (
                <>
                  <span className="flex items-center gap-1.5">
                    <Kbd>↵</Kbd> save
                  </span>
                  <span className="flex items-center gap-1.5">
                    <Kbd>Esc</Kbd> cancel
                  </span>
                </>
              ) : (
                <>
                  <span className="flex items-center gap-1.5">
                    <Kbd>↑↓</Kbd> navigate
                  </span>
                  {selectedId != null && (
                    <>
                      <span className="flex items-center gap-1.5">
                        <Kbd>↵</Kbd> edit
                      </span>
                      <span className="flex items-center gap-1.5">
                        <Kbd>⌫</Kbd> delete
                      </span>
                      {!sendBlocked && (
                        <span className="flex items-center gap-1.5">
                          <Kbd>⌘↵</Kbd> send now
                        </span>
                      )}
                    </>
                  )}
                </>
              )}
            </div>
          </>
        )}
      </div>
    </TooltipProvider>
  );
});

const QueueWaitElapsed = memo(function QueueWaitElapsed({ startedAt, active }: { startedAt: number; active: boolean }) {
  const now = useVisibleClock(active);
  return <span aria-live="off" className="tabular-nums">{formatElapsed(Math.max(0, now - startedAt))}</span>;
});

/** 24px icon button with a Radix tooltip. Disabled buttons keep pointer
 *  events (a disabled control with no explanation is a dead end — the
 *  tooltip carries the "why", e.g. "Cursor doesn't support steering"). */
function RowAction({
  label,
  onClick,
  disabled,
  destructive,
  children,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  destructive?: boolean;
  children: ReactNode;
}) {
  return (
    <Tooltip label={label}>
      <button
        type="button"
        aria-label={label}
        aria-disabled={disabled || undefined}
        onClick={disabled ? undefined : onClick}
        className={cn(
          "flex size-6 items-center justify-center rounded-sm transition-colors",
          disabled
            ? "text-fg3 cursor-default"
            : destructive
              ? "text-fg2 hover:bg-bg1-hover hover:text-red-text"
              : "text-fg2 hover:bg-bg1-hover hover:text-fg1",
        )}
      >
        {children}
      </button>
    </Tooltip>
  );
}
