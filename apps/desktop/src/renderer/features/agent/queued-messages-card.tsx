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
//   │ │ helloo                     ⧉  ✎  🗑  ↑ │ │   hover/selected row actions
//   │ └───────────────────────────────────────┘ │
//   │   hi there                                │
//   │ ────────────────────────────────────────  │
//   │ [↑↓] navigate                             │   footer shortcut hints
//   └───────────────╔═══════════════════════════╧═══╗
//                   ║  composer…                    ║
//
// Actions per row: Copy (the full text), Edit (loads the message into the composer — see
// agent-chat's "Editing queued message" mode), Delete, and Send now. Send
// now STEERS the running turn for Claude, Codex and Cursor. For a harness
// without steering the arrow is disabled with an explanatory
// tooltip. While the chat is idle (queue parked behind an edit), Send now
// is a plain out-of-order flush and is always allowed.
//
// Keyboard: ↑ from the composer's first line walks up into the list; ↑/↓
// move the selection; ⌥↑/⌥↓ move the selected row; ↵ edits; ⌘↵ sends now;
// ⌘C copies; ⌫ deletes; Esc returns to the composer. The composer keeps DOM
// focus the whole time — the selection is virtual, so typing any character
// drops back into the draft. Rows can also be dragged to change the send
// order: the dragged row fades in place, a thin line marks where it lands,
// and it moves on drop.
// ──────────────────────────────────────────────────────────

import { Kbd } from "../../shared/ui/primitives/kbd";
import { DOCK_CARD_CLS } from "./composer-shell";
import { memo, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from "react";
import {
  ArrowUp,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Paperclip,
  Pencil,
  Trash2,
} from "lucide-react";

import { cn } from "@/renderer/shared/ui/cn";
import { formatElapsed } from "@/renderer/shared/ui/loading/live-duration";
import { Button, Tooltip, TooltipProvider } from "@/renderer/shared/ui/primitives";
import { useVisibleClock } from "../../state/use-visible-clock";
import type { CloudPromptRow } from "./cloud-prompt-presentation";
import type { AgentTextMessage } from "./use-agent-session";
import { isPrAutoAction } from "./auto-action";
import type { QueuePauseReason } from "./send-queue";
import { useSendKeyNames } from "../settings/send-key";
import { cloudMemoryInUse, PutToSleepMenu, type CloudMemoryFull } from "../../shell/cloud-wake";

const PAUSED_LABEL: Record<QueuePauseReason, string> = {
  stop: "Paused after Stop",
  reload: "Paused after reload",
  reconnect: "Paused after reconnect",
  "send-failed": "Paused, send failed",
  "turn-failed": "Paused, turn failed",
  unconfirmed: "Paused, delivery unconfirmed",
};

export type QueuedRowAction = "edit" | "delete" | "send";

export interface QueuedMessagesCardProps {
  /** Still-pending queued sends, FIFO (oldest first — send order). */
  messages: CloudPromptRow[];
  /** Row highlighted by ↑/↓ navigation (also set by hover-independent
   *  clicks). null = composer has the virtual focus. */
  selectedId: string | null;
  /** Row currently loaded into the composer for editing. */
  editingId: string | null;
  /** What the editing row says it is, at its end. Absent: nothing. */
  editingLabel?: string;
  collapsed: boolean;
  onToggleCollapsed: () => void;
  /** Absent: the keyboard does not reach these rows. */
  onSelect?: (id: string | null) => void;
  onEdit: (id: string) => void;
  /** Save the in-progress composer edit (tick icon on the editing row). */
  onSaveEdit: () => void;
  /** True while the composer edit is empty — the tick can't save nothing. */
  saveDisabled: boolean;
  onDelete: (id: string) => void;
  onSendNow: (id: string) => void;
  /** Copy a row's full text. The row shows a tick while `copiedId` is it. */
  onCopy?: (id: string) => void;
  copiedId?: string | null;
  /** Move a row before `beforeId` (null = last). Absent: rows don't move. */
  onMove?: (id: string, beforeId: string | null) => void;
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
  /** It waits for its workspace to be set up or to wake. */
  waitingForWorkspace?: boolean;
  /** While it waits for the workspace: no memory is left to wake it. */
  memoryFull?: CloudMemoryFull;
  /** The queue owns the single persistent reason and explicit Retry action. */
  notSent?: boolean;
  statusMessage?: string;
  /** Workspace-start display origin, separate from an accepted turn's clock. */
  statusStartedAt?: number;
  active?: boolean;
  onReconnect?: () => void;
  /** Where the reason can be changed. For what was not sent it stands in place of Retry, which wouldn't help. */
  onSettings?: () => void;
  /** In place of the pause reason's own words. */
  pausedLabel?: string;
  onResume?: () => void;
  /** Who sent a row, at its end until the row's actions show. */
  senderOf?: (id: string) => string;
  /** What can be done with a row besides Copy. Absent: everything. */
  actionsOf?: (id: string) => readonly QueuedRowAction[];
  /** Name for a provider without mid-turn steering. */
  agentName: string;
}

export const QueuedMessagesCard = memo(function QueuedMessagesCard({
  messages,
  selectedId,
  editingId,
  editingLabel,
  collapsed,
  onToggleCollapsed,
  onSelect,
  onEdit,
  onSaveEdit,
  saveDisabled,
  onDelete,
  onSendNow,
  onCopy,
  copiedId = null,
  onMove,
  steeringSupported,
  streaming,
  mayReplaceBackgroundProcess = false,
  paused = false,
  pauseReason,
  waiting = false,
  waitingForWorkspace = false,
  memoryFull,
  notSent = false,
  statusMessage: givenStatusMessage,
  statusStartedAt,
  active = true,
  onReconnect,
  onSettings,
  pausedLabel,
  onResume,
  senderOf,
  actionsOf,
  agentName,
}: QueuedMessagesCardProps) {
  const editing = editingId != null;
  const full = waitingForWorkspace ? memoryFull : undefined;
  const starting = waitingForWorkspace && !full && messages.some(row => row.cloudWaiting);
  const statusMessage = full ? cloudMemoryInUse(full) : starting ? "Starting workspace…" : givenStatusMessage;
  const sendKey = useSendKeyNames();
  const listRef = useRef<HTMLDivElement>(null);
  const drag = useRowDrag(listRef, messages, editing ? undefined : onMove, onSelect);
  if (messages.length === 0) return null;
  const reorderable = !editing && !!onMove && messages.filter(rowMovable).length > 1;
  const can = (id: string, action: QueuedRowAction) => actionsOf?.(id).includes(action) ?? true;
  const selectedCan = (action: QueuedRowAction) => selectedId != null && can(selectedId, action);
  const sendBlocked = waitingForWorkspace || waiting || streaming && !steeringSupported;
  const sendLabel = waitingForWorkspace ? "Waiting for workspace" : waiting ? "Waiting for agent" : sendBlocked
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
            {waitingForWorkspace && !starting ? "Waiting for workspace" : waiting ? "Waiting for agent" : notSent ? "Not sent" : <>
              <span className="whitespace-nowrap">{`${messages.length} queued message${messages.length === 1 ? "" : "s"}`}</span>
              {paused && <>{" · "}<span className="whitespace-nowrap">{pausedLabel ?? (pauseReason && PAUSED_LABEL[pauseReason]) ?? "Paused"}</span></>}
            </>}
          </span>
          {collapsed ? (
            <ChevronUp size={16} aria-hidden="true" />
          ) : (
            <ChevronDown size={16} aria-hidden="true" />
          )}
        </button>
          {full && <PutToSleepMenu full={full} variant="ghost" />}
          {onReconnect && <Button variant="ghost" size="compact" onClick={onReconnect}>Reconnect</Button>}
          {onSettings && !notSent && <Button variant="ghost" size="compact" onClick={onSettings}>Open Settings</Button>}
          {onResume && <Button variant="ghost" size="compact" onClick={onResume}>Resume</Button>}
        </div>
        {statusMessage && <div role="status" className="text-fg3 px-3.5 pb-2 text-xs">
          {statusMessage}
          {statusStartedAt !== undefined && <> · <QueueWaitElapsed startedAt={statusStartedAt} active={active} /></>}
        </div>}
        {!collapsed && messages.length > 0 && (
          <>
            <div
              ref={listRef}
              className={cn("border-border1 relative flex flex-col gap-0.5 border-t px-1.5 py-1.5", drag.state && "cursor-grabbing select-none")}
            >
              {drag.state?.lineTop != null && (
                <div
                  aria-hidden="true"
                  data-queued-drop=""
                  className="bg-accent pointer-events-none absolute inset-x-2.5 top-0 z-2 h-0.5 rounded-full transition-transform duration-fast ease-out"
                  style={{ transform: `translateY(${drag.state.lineTop - 1}px)` }}
                />
              )}
              {messages.map((m) => {
                const canTakeBack = m.cloudWaiting && m.queuedEditable;
                const isEditing = m.id === editingId;
                const isSelected = m.id === selectedId || isEditing;
                const dragging = drag.state?.id === m.id;
                const forwarded = isPrAutoAction(m.autoAction) ? m.segments?.map(segment =>
                  segment.type === "text" ? segment.text : segment.type === "mention" ? segment.label : ` ${segment.name} `
                ).join("").replace(/\s+/g, " ").trim() : undefined;
                // A file can go without a word.
                const words = m.text || (m.attachments ?? []).map(file => file.name).join(", ");
                return (
                  <div
                    key={m.id}
                    data-queued-id={m.id}
                    data-queued-dragging={dragging || undefined}
                    onClick={() => onSelect?.(m.id)}
                    onPointerDown={reorderable && rowMovable(m) ? (event) => drag.start(m.id, event) : undefined}
                    className={cn(
                      "group/qrow flex items-center gap-2 rounded-md px-2.5 py-2",
                      !drag.state && "cursor-default",
                      dragging
                        ? "bg-bg2-hover"
                        : isEditing
                          ? "border-border2 bg-bg2 border"
                          : isSelected
                            ? "bg-bg2-hover"
                            : !drag.state && "hover:bg-bg2-hover",
                    )}
                  >
                    <Tooltip label={forwarded ? `${words} · ${forwarded}` : words}>
                      <span className="min-w-0 flex-1 select-text">
                        <span className={cn("block truncate text-sm", dragging ? "text-fg3" : "text-fg1")}>{words}</span>
                        {forwarded && <span className={cn("block truncate text-xs", dragging ? "text-fg3" : "text-fg2")}>{forwarded}</span>}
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
                    {isEditing && editingLabel && <span className="text-fg2 shrink-0 text-xs">{editingLabel}</span>}
                    <div className="grid shrink-0 items-center justify-items-end">
                    {senderOf && (
                      <span
                        data-queued-sender=""
                        className={cn(
                          "text-fg3 pointer-events-none col-start-1 row-start-1 text-xs",
                          (isSelected || notSent) && !drag.state ? "opacity-0" : !drag.state && "group-focus-within/qrow:opacity-0 group-hover/qrow:opacity-0",
                        )}
                      >
                        {senderOf(m.id)}
                      </span>
                    )}
                    <div
                      className={cn(
                        "col-start-1 row-start-1 flex items-center gap-0.5",
                        drag.state
                          ? "opacity-0"
                          : isSelected || notSent
                            ? "opacity-100"
                            : "opacity-0 group-focus-within/qrow:opacity-100 group-hover/qrow:opacity-100",
                      )}
                      // Row-click selects; the buttons act on their own row —
                      // don't let the bubble re-select mid-action.
                      onClick={(e) => e.stopPropagation()}
                    >
                      {onCopy && (
                        <RowAction
                          label={copiedId === m.id ? "Copied" : "Copy"}
                          onClick={() => onCopy(m.id)}
                        >
                          {copiedId === m.id ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
                        </RowAction>
                      )}
                      {isEditing ? (
                        <RowAction
                          label="Save"
                          onClick={onSaveEdit}
                          disabled={saveDisabled}
                        >
                          <Check size={14} aria-hidden="true" />
                        </RowAction>
                      ) : can(m.id, "edit") && (
                        <RowAction
                          label="Edit"
                          onClick={() => onEdit(m.id)}
                          disabled={editing || m.queuedEditable === false || !!m.queuedDelivery && !canTakeBack}
                        >
                          <Pencil size={14} aria-hidden="true" />
                        </RowAction>
                      )}
                      {can(m.id, "delete") && <RowAction
                        label={notSent ? "Remove" : "Delete"}
                        destructive
                        onClick={() => onDelete(m.id)}
                        disabled={!actionsOf && !!m.queuedDelivery && !canTakeBack}
                      >
                        <Trash2 size={14} aria-hidden="true" />
                      </RowAction>}
                      {!can(m.id, "send") ? null : notSent && onSettings ? (
                        <Button variant="ghost" size="compact" onClick={onSettings}>Open Settings</Button>
                      ) : notSent && !m.queuedDelivery ? (
                        <Button variant="ghost" size="compact" onClick={() => onSendNow(m.id)} disabled={sendBlocked}>Retry</Button>
                      ) : (
                        <RowAction
                          label={m.cloudWaiting ? sendLabel : m.queuedDelivery === "sending" ? "Sending…" : m.queuedDelivery === "unconfirmed" ? "Retry delivery" : sendLabel}
                          onClick={() => onSendNow(m.id)}
                          disabled={sendBlocked || m.queuedDelivery === "sending"}
                        >
                          <ArrowUp size={14} aria-hidden="true" />
                        </RowAction>
                      )}
                    </div>
                    </div>
                  </div>
                );
              })}
            </div>
            {onSelect && <div className="border-border1 text-fg2 flex items-center gap-3 border-t px-3.5 py-2 text-xs">
              {editing ? (
                <>
                  <span className="flex items-center gap-1.5">
                    <Kbd>{sendKey.glyph}</Kbd> save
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
                      {selectedCan("edit") && <span className="flex items-center gap-1.5">
                        <Kbd>↵</Kbd> edit
                      </span>}
                      {selectedCan("delete") && <span className="flex items-center gap-1.5">
                        <Kbd>⌫</Kbd> delete
                      </span>}
                      {reorderable && messages.some((m) => m.id === selectedId && rowMovable(m)) && (
                        <span className="flex items-center gap-1.5">
                          <Kbd>⌥↑↓</Kbd> move
                        </span>
                      )}
                      {!sendBlocked && selectedCan("send") && !messages.some(row => row.id === selectedId && row.cloudWaiting) && (
                        <span className="flex items-center gap-1.5">
                          <Kbd>⌘↵</Kbd> send now
                        </span>
                      )}
                    </>
                  )}
                </>
              )}
            </div>}
          </>
        )}
      </div>
    </TooltipProvider>
  );
});

/** A row already being delivered keeps its place. */
function rowMovable(message: AgentTextMessage): boolean {
  return !message.queuedDelivery;
}

const DRAG_THRESHOLD_PX = 4;

interface RowDragState {
  id: string;
  /** Where the insertion line sits in the list, or null for a no-op drop. */
  lineTop: number | null;
}

/** Whole-row pointer drag. Rows stay put until the drop, so their layout is
 *  measured once when the drag starts. */
function useRowDrag(
  listRef: RefObject<HTMLDivElement | null>,
  messages: AgentTextMessage[],
  onMove: ((id: string, beforeId: string | null) => void) | undefined,
  onSelect: ((id: string | null) => void) | undefined,
) {
  const [state, setState] = useState<RowDragState | null>(null);
  const cleanupRef = useRef<(() => void) | null>(null);
  const latest = useRef({ messages, onMove, onSelect });
  latest.current = { messages, onMove, onSelect };
  useEffect(() => () => cleanupRef.current?.(), []);
  // A row that vanishes (sent, removed) mid-drag ends the drag.
  const draggedId = state?.id;
  useEffect(() => {
    if (draggedId && !messages.some((m) => m.id === draggedId)) cleanupRef.current?.();
  }, [draggedId, messages]);

  const start = (id: string, event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !onMove || (event.target as Element).closest("button")) return;
    const list = listRef.current;
    if (!list) return;
    cleanupRef.current?.();
    const startY = event.clientY;
    const pointerId = event.pointerId;
    // Row edges relative to the list, so a scrolling transcript can't skew them.
    let rects: { top: number; bottom: number }[] | null = null;
    let target: number | null = null;
    const end = (commit: boolean) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("keydown", key, true);
      cleanupRef.current = null;
      setState(null);
      if (!commit || !rects) return;
      const { messages: rows, onMove: reorder, onSelect: select } = latest.current;
      select?.(id);
      if (target !== null) reorder?.(id, rows[target]?.id ?? null);
    };
    const move = (e: PointerEvent) => {
      if (e.pointerId !== pointerId) return;
      if (!rects) {
        if (Math.abs(e.clientY - startY) < DRAG_THRESHOLD_PX) return;
        const origin = list.getBoundingClientRect().top;
        rects = [...list.querySelectorAll<HTMLElement>("[data-queued-id]")].map((row) => {
          const rect = row.getBoundingClientRect();
          return { top: rect.top - origin, bottom: rect.bottom - origin };
        });
      }
      e.preventDefault();
      // The press may have started a text selection; a drag is not one.
      const selection = window.getSelection();
      if (selection && !selection.isCollapsed) selection.removeAllRanges();
      const rows = latest.current.messages;
      const from = rows.findIndex((m) => m.id === id);
      if (from < 0 || rects.length !== rows.length) return end(false);
      const y = e.clientY - list.getBoundingClientRect().top;
      let gap = rects.findIndex((rect) => y < (rect.top + rect.bottom) / 2);
      if (gap < 0) gap = rects.length;
      const lands = gap !== from && gap !== from + 1 && (gap === rows.length || rowMovable(rows[gap]!));
      target = lands ? gap : null;
      const lineTop = !lands ? null
        : gap === 0 ? rects[0]!.top - 2
          : gap === rects.length ? rects[gap - 1]!.bottom + 2
            : (rects[gap - 1]!.bottom + rects[gap]!.top) / 2;
      setState((current) => current?.id === id && current.lineTop === lineTop ? current : { id, lineTop });
    };
    const up = (e: PointerEvent) => { if (e.pointerId === pointerId) end(true); };
    const cancel = (e: PointerEvent) => { if (e.pointerId === pointerId) end(false); };
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || !rects) return;
      e.preventDefault();
      e.stopPropagation();
      end(false);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("keydown", key, true);
    cleanupRef.current = () => end(false);
  };

  return { state, start };
}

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
