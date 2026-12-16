// ============================================
// COMPONENT: CanvasComposerPlaceholder
// PURPOSE: Holds the composer's place in the chat column while Ask agent
//          shows it on the Design canvas, with Bring back to return it.
// USED IN: AgentChat
// ============================================

import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { Sparkles } from "lucide-react";

import { Button } from "@/renderer/shared/ui/primitives";

/** The composer card, in its column or in the canvas slot. */
export function withCanvasComposerSlot(slot: HTMLElement | null, card: ReactNode): ReactNode {
  return slot ? createPortal(card, slot) : card;
}

export function CanvasComposerPlaceholder({ onBringBack }: { onBringBack: () => void }) {
  return (
    <div
      data-canvas-composer-placeholder=""
      className="border-border1 text-fg3 flex h-11 w-full min-w-0 items-center gap-2 rounded-lg border border-dashed px-3 text-xs"
    >
      <Sparkles className="size-3.5 shrink-0" aria-hidden="true" />
      <span className="min-w-0 flex-1 truncate">Writing on the Design canvas</span>
      <Button size="compact" variant="ghost" onClick={onBringBack}>
        Bring back
      </Button>
    </div>
  );
}
