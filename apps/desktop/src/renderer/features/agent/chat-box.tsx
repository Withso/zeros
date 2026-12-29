import type { ComponentProps, DragEvent, ReactNode, RefObject } from "react";
import { Check, Square } from "lucide-react";
import { composerAskCardClasses, composerAskContentClasses, ComposerAskPill } from "@/renderer/shared/ui/composer-ask";
import { COMPOSER_DOCK_FADE } from "@/renderer/shared/ui/composer-surface";
import { Tooltip } from "@/renderer/shared/ui/primitives";
import { PromptInput, PromptInputBody, PromptInputSubmit, PromptInputToolbar, PromptInputTools } from "@/renderer/shared/ui/primitives/elements";
import { IconButton } from "@/renderer/shared/ui/primitives/icon-button";
import { Button, cn } from "../../shared/ui";
import { AddedDirectories, type AddedDirectoriesProps } from "./added-directories";
import { BoundaryPortsPill } from "./boundary-ports";
import { CanvasComposerPlaceholder, withCanvasComposerSlot } from "./canvas-composer-placeholder";
import { ComposerAttachmentMenu } from "./composer-attachment-menu";
import type { ComposerEditorApi } from "./composer-editor";
import { ComposerConcealedContext, PlanModeFrame } from "./composer-pills";
import { ComposerResizeEdge } from "./composer-resize-edge";
import { COMPOSER_DRAG_CLS, COMPOSER_FILE_ACCEPT, COMPOSER_SEND_CLS, COMPOSER_SURFACE_CLS, COMPOSER_SURFACE_RADIUS, ComposerDropVeil } from "./composer-shell";
import type { composerSubmitState } from "./composer-submit-action";
import { ComposerTools } from "./composer-tools";
import { ContextGauge, type ContextGaugeProps } from "./context-gauge";
import { QueuedMessagesCard, type QueuedMessagesCardProps } from "./queued-messages-card";
import { useShortcutAriaKeys, useShortcutText } from "../../state/shortcuts";

type ComposerSubmit = ReturnType<typeof composerSubmitState>;

/** What a chat's place answers its message box. What it leaves out isn't shown. */
export interface ChatBoxPlace {
  /** What waits, and what may be done with it. */
  queue: QueuedMessagesCardProps;
  /** Above the waiting messages: what goes on beside the chat, such as its goal and its tasks. */
  beside?: ReactNode;
  /** Below them: what the chat asks of the person. */
  asks?: ReactNode;
  /** Right above the field: how its workspace wakes. */
  wake?: ReactNode;
  /** What floats above all of it. */
  toasts?: ReactNode;
  /** Why the choice of a model didn't take. */
  notice?: ReactNode;
  /** The agent's model, permissions and other options. */
  pills?: ReactNode;
  attach?: Omit<ComponentProps<typeof ComposerAttachmentMenu>, "concealed"> & {
    fileInputRef: RefObject<HTMLInputElement>;
    onFiles: (files: FileList | null) => void;
  };
  /** The folders besides the chat's own. */
  directories?: AddedDirectoriesProps;
  /** The design frame the next message takes along. */
  frame?: ReactNode;
  ports?: ComponentProps<typeof BoundaryPortsPill>;
  tools?: Omit<ComponentProps<typeof ComposerTools>, "concealed">;
  context?: ContextGaugeProps;
  onStop: () => void;
  /** Why the running turn can't be stopped from here now. */
  stopBlocked?: string;
  /** Stands where the field would, for somebody who may not write in this chat. */
  instead?: ReactNode;
}

export interface ChatBoxProps {
  place: ChatBoxPlace;
  composerDockRef: RefObject<HTMLDivElement>;
  composerCardRef: RefObject<HTMLDivElement>;
  surfaceActive: boolean;
  interactive: boolean;
  /** Not shown while its chat isn't in use. What is typed stays. */
  composerConcealed: boolean;
  /** In a split pane that isn't the active one, the box is its Ask pill. */
  ask: {
    collapsed: boolean;
    agent: string;
    onActivate: () => void;
    buttonRef: RefObject<HTMLButtonElement>;
    labelRef: RefObject<HTMLSpanElement>;
  };
  /** Where the Design canvas shows the box instead. */
  canvasComposerSlot: HTMLElement | null;
  onBringBack: () => void;
  /** A mode that asks before it changes anything. */
  composerGuarded: boolean;
  composerEditorContent: ReactNode;
  composerSuggestionPopup: ReactNode;
  dragActive: boolean;
  dragHandlers: ComposerEditorApi["dragHandlers"] | undefined;
  composerSubmit: ComposerSubmit;
  submitComposer: (extras?: { followUpBehavior: NonNullable<ComposerSubmit["followUpBehaviorOverride"]> }) => unknown;
  /** Set while the box holds a waiting message instead of a new one. */
  edit?: { onCancel: () => void; canSave: boolean };
  saveQueuedEdit: () => unknown;
  send: { label: string; shortcut: string | undefined; status: ComponentProps<typeof PromptInputSubmit>["status"]; disabled: boolean;
    /** Why nothing can be sent from here now, in place of the label. */
    blocked?: string };
  /** The key that sends, as its tooltip and assistive tech name it. */
  sendKey: { glyph: string; aria: string };
}

/**
 * The message box at the bottom of a chat: what waits, what the chat asks, the
 * field and its buttons. It draws what the chat's place answers and never asks
 * which place that is.
 */
export function ChatBox({
  place, composerDockRef, composerCardRef, surfaceActive, interactive, composerConcealed, ask, canvasComposerSlot, onBringBack, composerGuarded,
  composerEditorContent, composerSuggestionPopup, dragActive, dragHandlers, composerSubmit, submitComposer, edit, saveQueuedEdit,
  send: { label: composerSendLabel, shortcut: hasSendKey, status, disabled, blocked }, sendKey,
}: ChatBoxProps) {
  const composerSendShortcut = hasSendKey && sendKey.aria;
  const { collapsed: askCollapsed, onActivate: activateAskPane } = ask;
  const { attach, tools } = place;
  const stopKeys = useShortcutText("stop-agent"), stopAriaKeys = useShortcutAriaKeys("stop-agent");
  return (<>
    <div ref={composerDockRef} data-workspace-use="chat" className={cn("relative mx-auto box-border flex w-full max-w-(--chat-column) min-w-0 shrink-0 flex-col gap-2 border-t-0 bg-transparent px-7 pt-0 pb-4", place.instead && "pb-0")}>
      {/* pt-0 puts the column's top on its topmost card, so this one fade
          sits on the composer alone or on the highest docked card.
          Portaled pickers carry their own. */}
      <div aria-hidden="true" data-composer-dock-fade="" className={COMPOSER_DOCK_FADE} />
      {place.toasts}
      {/* Docked cards and the composer stand 8px apart; queued messages
          are a card of their own rather than tucked under the composer. */}
      {place.beside}
      {/* Sends typed mid-turn dock here as a card above the permission or
          question card. ↑ from the composer walks the list. */}
      <QueuedMessagesCard {...place.queue} />
      {place.asks}
      {!place.instead && !composerConcealed && place.wake}
      {/* Provider (not a DOM wrapper): tells popover-bearing pills inside
        the card (ModelPill) to close while the composer is concealed —
        their portaled content would otherwise strand at the viewport
        origin once this card goes display:none. */}
      {canvasComposerSlot ? <CanvasComposerPlaceholder onBringBack={onBringBack} /> : null}
      {!place.instead && withCanvasComposerSlot(canvasComposerSlot, <ComposerConcealedContext.Provider value={composerConcealed || askCollapsed}>
        <div
          ref={composerCardRef}
          data-composer-ask={askCollapsed ? "pill" : "composer"}
          className={cn(
            "relative flex w-full min-w-0 flex-col border px-3.5 py-3",
            // bg1-raised + composer-border, shared with Create, user
            // messages and the cards docked above; focusing or typing
            // changes nothing.
            COMPOSER_SURFACE_CLS,
            COMPOSER_SURFACE_RADIUS,
            composerAskCardClasses(askCollapsed),
            dragActive && COMPOSER_DRAG_CLS,
            // Guarded modes (Claude Plan / Codex Ask / Cursor Ask): hide the
            // solid border; the SVG dotted frame below provides the visible
            // edge (spaced round dots, --border4). The pill keeps its edge.
            composerGuarded && !dragActive && !askCollapsed && "!border-transparent",
            // Hidden only while the chat isn't interactive; cards dock
            // above it instead. hidden (not unmount) so the typed draft +
            // attachments survive.
            composerConcealed && "hidden",
          )}
          {...(askCollapsed && dragHandlers
            ? { ...dragHandlers, onDrop: (event: DragEvent) => { dragHandlers.onDrop(event); activateAskPane(); } }
            : (dragHandlers ?? {}))}
        >
          {/* Guarded-mode dotted frame (spaced round dots) — overlays the
          card edge; anchors to this relative card. */}
          {composerGuarded && !dragActive && !askCollapsed && <PlanModeFrame />}
          <ComposerResizeEdge enabled={interactive && !composerConcealed && !askCollapsed} />
          {/* Slash / @ / # pickers anchor to THIS card (position: relative)
          so the popover matches the composer width,
          not the full-width wrapper above. */}
          {!askCollapsed && composerSuggestionPopup}
          {dragActive && !askCollapsed && <ComposerDropVeil />}
          <ComposerAskPill {...ask} />
          <div className={composerAskContentClasses(askCollapsed)} {...(askCollapsed ? { inert: "" } : {})}>
          <PromptInput
            onSubmit={(e) => {
              e.preventDefault();
              // Enter is handled by the editor keymap; this is the visible action.
              if (composerSubmit.primary === "save") {
                void saveQueuedEdit();
                return;
              }
              void submitComposer(
                composerSubmit.followUpBehaviorOverride
                  ? { followUpBehavior: composerSubmit.followUpBehaviorOverride }
                  : undefined,
              );
            }}
          >
            <PromptInputBody className="items-stretch rounded-none border-0 bg-transparent p-0 shadow-none has-[[data-slot=input-group-control]:focus-visible]:ring-0">
              {place.notice}
              {/* Queued-edit banner: the composer is temporarily holding a
              QUEUED message. Cancel restores the stashed draft; the send key / the
              tick below saves back onto the queue entry. */}
              {/* A 32px row whose text sits on the editor's 14px column. */}
              {edit && (
                <div className="bg-bg1-raised-hover text-fg1 -mx-2 mb-1 flex min-h-8 items-center justify-between gap-2 rounded-lg pr-1 pl-2 text-xs leading-4.5">
                  <span>Editing queued message</span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="compact"
                    onClick={edit.onCancel}
                    className="shrink-0"
                  >
                    Cancel
                  </Button>
                </div>
              )}
              {/* `/add-dir` context pills — extra directories Claude can access
              beyond the cwd. INSIDE the card (bg-bg1 chips); renders
              nothing when there are none. */}
              {place.directories && <AddedDirectories {...place.directories} />}
              {composerEditorContent}
              {place.frame}
              <PromptInputToolbar
                data-permission-feedback-boundary=""
                className="min-w-0 flex-nowrap gap-1.5 pt-1 pr-0 pb-1 pl-0"
              >
                {/* Primary action is 28px; other actions stay compact. */}
                <PromptInputTools className="min-w-0 flex-nowrap gap-1">
                  {/* The locally stateful menu opens without re-rendering
                  the chat. Modal/file actions remain deferred past Radix
                  focus restoration inside the island. */}
                  {attach && <>
                    <ComposerAttachmentMenu
                      concealed={composerConcealed || askCollapsed}
                      onAttachFiles={attach.onAttachFiles}
                      onAttachTranscript={attach.onAttachTranscript}
                      onLinkWorkspace={attach.onLinkWorkspace}
                      onIntent={attach.onIntent}
                    />
                    <input
                      ref={attach.fileInputRef}
                      type="file"
                      accept={COMPOSER_FILE_ACCEPT}
                      multiple
                      style={{ display: "none" }}
                      onChange={(e) => attach.onFiles(e.target.files)}
                    />
                  </>}
                  {place.pills}
                  {place.ports && <BoundaryPortsPill {...place.ports} />}
                </PromptInputTools>
                <div
                  data-composer-toolbar-actions=""
                  className="flex shrink-0 items-center gap-1"
                >
                  {/* Always present in a chat that has them: an empty ring before the first turn, and
                      a disabled ring for Cursor, whose SDK reports no context fill. */}
                  {tools && <ComposerTools {...tools} concealed={composerConcealed || askCollapsed || !surfaceActive} />}
                  {place.context && <ContextGauge {...place.context} />}
                  {/* Queued-edit save tick. Send doubles as Save while editing;
                the tick stays for a consistent affordance, left of Stop so
                Send keeps the right-most slot. */}
                  {edit && (
                    <Button
                      type="button"
                      onClick={() => void saveQueuedEdit()}
                      disabled={!edit.canSave}
                      aria-label="Save queued message"
                      aria-keyshortcuts={sendKey.aria}
                      className="disabled:bg-bg2-hover disabled:text-fg2 size-8 shrink-0 rounded-sm p-0 disabled:opacity-100"
                    >
                      <Check className="size-4" />
                    </Button>
                  )}
                  {composerSubmit.stop && (
                    <Tooltip label={place.stopBlocked ?? "Stop"} shortcut={place.stopBlocked ? undefined : stopKeys}>
                      <IconButton
                        type="button"
                        size="compact"
                        label="Stop agent"
                        aria-keyshortcuts={stopAriaKeys}
                        aria-disabled={!!place.stopBlocked || undefined}
                        onClick={place.stopBlocked ? undefined : place.onStop}
                      >
                        <Square className="size-3" />
                      </IconButton>
                    </Tooltip>
                  )}
                  <Tooltip label={blocked ?? composerSendLabel} shortcut={blocked ? undefined : composerSendShortcut && sendKey.glyph}>
                    <PromptInputSubmit
                      aria-label={composerSendLabel}
                      aria-keyshortcuts={composerSendShortcut}
                      aria-disabled={!!blocked || undefined}
                      status={status}
                      disabled={!blocked && disabled}
                      className={COMPOSER_SEND_CLS}
                    />
                  </Tooltip>
                </div>
              </PromptInputToolbar>
            </PromptInputBody>
          </PromptInput>
          </div>
        </div>
      </ComposerConcealedContext.Provider>)}
      {/* Keeps the same height as Create's toolbar so the chrome doesn't
          jump between them. */}
    </div>
    {place.instead}
  </>);
}
