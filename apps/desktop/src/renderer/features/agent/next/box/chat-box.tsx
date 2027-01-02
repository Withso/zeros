import { cn } from "@/renderer/shared/ui";
import { COMPOSER_DOCK_FADE } from "@/renderer/shared/ui/composer-surface";
import { CanvasComposerPlaceholder, withCanvasComposerSlot } from "../../canvas-composer-placeholder";
import type { ChatBoxProps } from "../../chat-box";
import { ChatBoxCard } from "../../chat-box-card";
import { requestComposerFocus } from "../../composer-focus-handoff";
import { QueuedMessagesCard } from "../../queued-messages";
import { FrameHost } from "../look";
import { useWriting } from "./use-writing";

/**
 * The bottom of the new agent chat: the box, and the frame around it in which
 * what waits and what is asked hangs itself (InFrame). What doesn't yet stands
 * above it as a card, as today.
 */
export function NextChatBox({ composerDockRef, canvasComposerSlot, onBringBack, isWriting: hasText, ...card }: ChatBoxProps) {
  const { place, composerConcealed } = card;
  const { onInput, isWriting } = useWriting(card.composerCardRef);
  return (<>
    <div ref={composerDockRef} data-workspace-use="chat" onInput={onInput} className={cn("relative mx-auto box-border flex w-full max-w-(--chat-column) min-w-0 shrink-0 flex-col gap-2 border-t-0 bg-transparent px-7 pt-0 pb-4", place.instead && "pb-0")}>
      {/* The column begins at its topmost card, so this one fade sits on whatever that is. */}
      <div aria-hidden="true" data-composer-dock-fade="" className={COMPOSER_DOCK_FADE} />
      {place.toasts}
      {place.beside}
      <QueuedMessagesCard {...place.queue} />
      {place.asks}
      {!place.instead && !composerConcealed && place.wake}
      <FrameHost isWriting={() => isWriting() || !!hasText?.()} focusBox={requestComposerFocus} boxHidden={!canvasComposerSlot && (!!place.instead || composerConcealed)}>
        {canvasComposerSlot ? <CanvasComposerPlaceholder onBringBack={onBringBack} /> : null}
        {!place.instead && withCanvasComposerSlot(canvasComposerSlot, <ChatBoxCard {...card} />)}
      </FrameHost>
    </div>
    {place.instead}
  </>);
}
