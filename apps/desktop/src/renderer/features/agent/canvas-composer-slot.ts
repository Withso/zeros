// ============================================
// MODULE: Canvas composer slot
// PURPOSE: Lets the Design canvas host the active chat's own composer. Ask
//          agent opens a slot over the canvas; the chat with that id renders
//          its composer there through a portal, so the draft, attachments,
//          model and send path stay the one composer of that chat. One slot
//          at a time; its owner (a Design workspace) is the only one that
//          closes it, except Bring back in the chat, which closes any.
// USED IN: DesignCanvas (Ask agent), AgentChat
// ============================================

import { useSyncExternalStore } from "react";

export interface CanvasComposerSlot {
  /** The Design workspace that opened the slot. */
  owner: string;
  chatId: string;
  element: HTMLElement;
}

let current: CanvasComposerSlot | null = null;
const listeners = new Set<() => void>();

function publish(next: CanvasComposerSlot | null): void {
  if (
    current === next ||
    (current && next && current.owner === next.owner && current.chatId === next.chatId && current.element === next.element)
  )
    return;
  current = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function openCanvasComposer(slot: CanvasComposerSlot): void {
  publish(slot);
}

/** Closes the slot when `owner` holds it, or whichever slot is open. */
export function closeCanvasComposer(owner?: string): void {
  if (!current || (owner !== undefined && current.owner !== owner)) return;
  publish(null);
}

export function readCanvasComposer(): CanvasComposerSlot | null {
  return current;
}

/** The element this chat's composer renders into, or null for its column. */
export function useCanvasComposerSlot(chatId: string | null | undefined): HTMLElement | null {
  return useSyncExternalStore(subscribe, () => (chatId && current?.chatId === chatId ? current.element : null));
}

/** Whether `owner` holds the slot. */
export function useCanvasComposerOpen(owner: string | null | undefined): boolean {
  return useSyncExternalStore(subscribe, () => Boolean(owner) && current?.owner === owner);
}
