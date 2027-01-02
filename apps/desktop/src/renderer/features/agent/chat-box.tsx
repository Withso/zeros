import type { ComponentProps, ReactNode, RefObject } from "react";
import { COMPOSER_DOCK_FADE } from "@/renderer/shared/ui/composer-surface";
import type { PromptInputSubmit } from "@/renderer/shared/ui/primitives/elements";
import { cn } from "../../shared/ui";
import type { AddedDirectoriesProps } from "./added-directories";
import type { BoundaryPortsPill } from "./boundary-ports";
import { CanvasComposerPlaceholder, withCanvasComposerSlot } from "./canvas-composer-placeholder";
import { ChatBoxCard } from "./chat-box-card";
import type { ComposerAttachmentMenu } from "./composer-attachment-menu";
import type { ComposerEditorApi } from "./composer-editor";
import type { composerSubmitState } from "./composer-submit-action";
import type { ComposerTools } from "./composer-tools";
import type { ContextGaugeProps } from "./context-gauge";
import { QueuedMessagesCard } from "./queued-messages";
import type { QueuedMessagesCardProps } from "./queued-messages-card";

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
    /** "next": more questions are open. Without it, a message is sent. */
    icon?: "next";
    /** Why nothing can be sent from here now, in place of the label. */
    blocked?: string };
  /** The key that sends, as its tooltip and assistive tech name it. */
  sendKey: { glyph: string; aria: string };
  /** Something in the frame owns what is written. "answer": Send answers it, so Stop never stands in its place. */
  asked?: "text" | "answer";
  /** Somebody writes in the box right now. */
  isWriting?: () => boolean;
}

/** What the box itself draws with: everything but what its dock needs. */
export type ChatBoxCardProps = Omit<ChatBoxProps, "composerDockRef" | "canvasComposerSlot" | "onBringBack" | "isWriting">;

/**
 * The message box at the bottom of a chat: what waits, what the chat asks, the
 * field and its buttons. It draws what the chat's place answers and never asks
 * which place that is.
 */
export function ChatBox({ composerDockRef, canvasComposerSlot, onBringBack, isWriting: _, ...card }: ChatBoxProps) {
  const { place, composerConcealed } = card;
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
      {canvasComposerSlot ? <CanvasComposerPlaceholder onBringBack={onBringBack} /> : null}
      {!place.instead && withCanvasComposerSlot(canvasComposerSlot, <ChatBoxCard {...card} />)}
      {/* Keeps the same height as Create's toolbar so the chrome doesn't
          jump between them. */}
    </div>
    {place.instead}
  </>);
}
