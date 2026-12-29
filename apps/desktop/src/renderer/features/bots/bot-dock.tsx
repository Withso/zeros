// What sits above a Bot's composer: one card for every unsent message (the
// queue, or a message a blocker kept) or the paused line; and what stands in
// its place: the Restore bar of an archived Bot, or Upgrade without Pro. The
// card shows the count, the rows and one action; no state label or instructions.

import { useId, useState, type ReactNode } from "react";
import { ArrowUp, Check, ChevronDown, ChevronUp, CircleAlert, CircleDashed, Pause, Pencil, Play, PlugZap, RotateCw, Trash2, WifiOff } from "lucide-react";

import { cn } from "../../shared/ui/cn";
import { Button } from "../../shared/ui/primitives/button";
import { IconButton } from "../../shared/ui/primitives/icon-button";
import { Kbd } from "../../shared/ui/primitives/kbd";
import { AgentIcon } from "../agent/agent-icon";
import { DOCK_CARD_CLS } from "../agent/composer-shell";
import { BotStopButton } from "./bot-composer";
import { BotRetryLine } from "./bot-retry-line";
import type { SendBlocker } from "./bots-model";
import { useSendKeyNames } from "../settings/send-key";

export interface PendingRow {
  id: string;
  text: string;
  /** Rows a blocker keeps or an in-flight request owns cannot be edited. */
  editable: boolean;
  /** The model it goes out with, only while the Bot works with another one. */
  model?: { agent: string; name: string };
}

export interface PendingAction {
  label: string;
  icon: "send" | "resume" | "retry" | "check" | "reconnect" | "review" | "archive";
  onClick: () => void;
  busy?: boolean;
  /** Held back (e.g. while a row is being edited), with the reason as its name. */
  disabledReason?: string;
  /** Recovery that replaces a machine is the card's main action. */
  primary?: boolean;
}

const ACTION_ICON: Record<PendingAction["icon"], ReactNode> = {
  send: <ArrowUp strokeWidth={1.5} />,
  resume: <Play strokeWidth={1.5} />,
  retry: <RotateCw strokeWidth={1.5} />,
  check: null,
  reconnect: <PlugZap strokeWidth={1.5} />,
  review: null,
  archive: null,
};

export function blockerLead(blocker: SendBlocker): ReactNode {
  switch (blocker.kind) {
    case "offline": return <WifiOff className="text-red-text size-3.5" strokeWidth={1.5} aria-hidden="true" />;
    case "unconfirmed": return <CircleDashed className="text-yellow-text size-3.5" strokeWidth={1.5} aria-hidden="true" />;
    case "reconnect": return <PlugZap className="text-yellow-text size-3.5" strokeWidth={1.5} aria-hidden="true" />;
    default: return <CircleAlert className="text-red-text size-3.5" strokeWidth={1.5} aria-hidden="true" />;
  }
}

function CardAction({ label, icon, onClick, busy, disabledReason, primary, quiet = false }: PendingAction & { quiet?: boolean }) {
  return (
    <Button
      type="button"
      variant={primary ? "primary" : "ghost"}
      size="compact"
      className={quiet ? "text-fg2" : undefined}
      loading={busy}
      aria-disabled={disabledReason ? true : undefined}
      aria-description={disabledReason}
      onClick={() => { if (!disabledReason) onClick(); }}
      data-bot-pending-action={icon}
    >
      {ACTION_ICON[icon]}
      {label}
    </Button>
  );
}

export function PendingCard({
  title,
  lead,
  detail,
  rows,
  action,
  secondary = null,
  editingId,
  selectedId,
  onSelect,
  onEdit,
  onSaveEdit,
  onCancelEdit,
  onDelete,
  kind,
}: {
  title: string;
  lead?: ReactNode;
  /** One line under the title, only where the action needs it explained. */
  detail?: string;
  rows: readonly PendingRow[];
  action: PendingAction | null;
  /** Another way on, quieter and before the action. */
  secondary?: PendingAction | null;
  editingId: string | null;
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  onEdit: (id: string) => void;
  onSaveEdit: () => void;
  onCancelEdit: () => void;
  onDelete: (id: string) => void;
  kind: "queue" | "blocker" | "recovery" | "wake" | "stop";
}) {
  const listId = useId();
  const [collapsed, setCollapsed] = useState(false);
  const several = rows.length > 1;
  const showRows = !collapsed || rows.length === 0;
  const sendKey = useSendKeyNames();
  return (
    <div className={cn(DOCK_CARD_CLS, "overflow-hidden")} data-bot-pending={kind} aria-label={title} role="group">
      <div className="flex min-h-9 items-center gap-2 pr-1.5 pl-3">
        {lead && <span className="inline-flex size-4 shrink-0 items-center justify-center">{lead}</span>}
        <span className="text-fg1 min-w-0 flex-1 truncate text-xs leading-4.5" data-bot-pending-title="">{title}</span>
        {rows.length > 0 && (
          <IconButton
            type="button"
            size="compact"
            label={collapsed ? "Show messages" : "Hide messages"}
            aria-expanded={!collapsed}
            aria-controls={listId}
            onClick={() => setCollapsed((value) => !value)}
          >
            {collapsed ? <ChevronUp strokeWidth={1.5} /> : <ChevronDown strokeWidth={1.5} />}
          </IconButton>
        )}
        {secondary && <CardAction {...secondary} quiet />}
        {action && <CardAction {...action} />}
      </div>
      {detail && <p className="text-fg2 m-0 px-3 pb-2.5 text-3xxs leading-4" data-bot-pending-detail="">{detail}</p>}
      {showRows && rows.length > 0 && (
        <div id={listId} role="list" className="border-border1 flex max-h-34 flex-col overflow-y-auto border-t p-1">
          {rows.map((row) => {
            const editing = row.id === editingId;
            const selected = row.id === selectedId || editing;
            return (
              <div
                key={row.id}
                role="listitem"
                data-bot-queue-row={row.id}
                data-selected={selected || undefined}
                className={cn(
                  "group/row flex min-h-8 min-w-0 items-center gap-1 rounded-lg pr-1 pl-2",
                  selected ? "bg-selected-bg" : "hover:bg-bg1-raised-hover",
                )}
                onFocus={() => onSelect(row.id)}
              >
                <span className="text-fg1 min-w-0 flex-1 truncate text-xs leading-4.5">{row.text}</span>
                {/* The buttons take the model's place while the row is pointed at or in focus. */}
                <span className="grid shrink-0 items-center justify-items-end *:[grid-area:1/1]">
                  {row.model && (
                    <span
                      className={cn("text-fg3 flex items-center gap-1 pr-1 text-xs leading-4.5", row.editable && (selected ? "opacity-0" : "group-hover/row:opacity-0 group-focus-within/row:opacity-0"))}
                      data-bot-queue-model=""
                    >
                      <AgentIcon agentId={row.model.agent} iconUrl={null} size={12} monochrome />
                      {row.model.name}
                    </span>
                  )}
                  {row.editable && (
                    <span className={cn("flex items-center gap-0.5", !selected && "opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100")}>
                      {editing ? (
                        <IconButton type="button" size="compact" label="Save" onClick={onSaveEdit}>
                          <Check strokeWidth={1.5} />
                        </IconButton>
                      ) : (
                        <IconButton type="button" size="compact" label="Edit message" onClick={() => onEdit(row.id)} data-bot-queue-edit="">
                          <Pencil strokeWidth={1.5} />
                        </IconButton>
                      )}
                      <IconButton type="button" size="compact" label="Delete message" onClick={() => onDelete(row.id)} data-bot-queue-delete="">
                        <Trash2 strokeWidth={1.5} />
                      </IconButton>
                    </span>
                  )}
                </span>
              </div>
            );
          })}
        </div>
      )}
      {showRows && editingId && (
        <div className="border-border1 text-fg3 flex h-7 items-center gap-3 border-t px-3 text-3xxs leading-4">
          <span className="flex items-center gap-1"><Kbd>{sendKey.glyph}</Kbd> save</span>
          <span className="flex items-center gap-1"><Kbd>Esc</Kbd> cancel</span>
          <Button type="button" variant="ghost" size="inline" className="ml-auto" onClick={onCancelEdit}>Cancel</Button>
        </div>
      )}
      {showRows && !editingId && several && selectedId && (
        <div className="border-border1 text-fg3 flex h-7 items-center gap-3 border-t px-3 text-3xxs leading-4" aria-hidden="true">
          <span className="flex items-center gap-1"><Kbd>↑↓</Kbd> navigate</span>
          <span className="flex items-center gap-1"><Kbd>↵</Kbd> edit</span>
          <span className="flex items-center gap-1"><Kbd>⌫</Kbd> delete</span>
        </div>
      )}
    </div>
  );
}

/** The conversation is an earlier copy while this computer is offline. */
export function OfflineLine({ label }: { label: string }) {
  return (
    <div role="status" className="flex min-h-8 items-center gap-2 px-3" data-bot-offline="">
      <WifiOff className="text-fg3 size-3.5 shrink-0" strokeWidth={1.5} aria-hidden="true" />
      <span className="text-fg2 min-w-0 truncate text-xs leading-4.5">{label}</span>
    </div>
  );
}

/** Paused with nothing pending: one line with Resume. */
export function PausedLine({ label, onResume, busy }: { label: string; onResume: () => void; busy: boolean }) {
  return (
    <div className={cn(DOCK_CARD_CLS, "flex min-h-9 items-center gap-2 pr-1.5 pl-3")} data-bot-paused="">
      <Pause className="text-fg3 size-3.5" strokeWidth={1.5} aria-hidden="true" />
      <span className="text-fg2 min-w-0 flex-1 text-xs leading-4.5">{label}</span>
      <Button type="button" variant="ghost" size="compact" loading={busy} onClick={onResume}>
        <Play strokeWidth={1.5} />
        Resume
      </Button>
    </div>
  );
}

/** An archived Bot reads its history; Restore replaces the composer. */
export function RestoreBar({ name, onRestore, busy, failed = false }: { name: string; onRestore: () => void; busy: boolean; failed?: boolean }) {
  return (
    <div className={cn(DOCK_CARD_CLS, "flex min-h-12 items-center gap-3 pr-2 pl-4")} data-bot-restore="">
      {failed ? <BotRetryLine cause={`Couldn’t restore ${name}`} busy={busy} onRetry={onRestore} /> : (
        <>
          <span className="text-fg2 min-w-0 flex-1 truncate text-xs leading-4.5">{name} is archived</span>
          <Button type="button" variant="secondary" loading={busy} onClick={onRestore} data-bot-restore-action="">
            Restore
          </Button>
        </>
      )}
    </div>
  );
}

/** Without Pro a Bot can only be read: Upgrade replaces the composer. What still
 * runs can be stopped, as the composer would. */
export function ProEndedBar({ running, stopping, onStop, onUpgrade }: { running: boolean; stopping: boolean; onStop: () => void; onUpgrade: () => void }) {
  return (
    <div className={cn(DOCK_CARD_CLS, "flex min-h-12 items-center gap-3 pr-2 pl-4")} data-bot-pro-ended="">
      <span className="text-fg2 min-w-0 flex-1 truncate text-xs leading-4.5">You no longer have access to Bots</span>
      {running && <BotStopButton stopping={stopping} onStop={onStop} />}
      <Button type="button" variant="secondary" onClick={onUpgrade} data-bot-upgrade="">Upgrade</Button>
    </div>
  );
}
