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

import { useEffect, useSyncExternalStore } from "react";

export interface CanvasComposerSlot {
  /** The Design workspace that opened the slot. */
  owner: string;
  chatId: string;
  element: HTMLElement;
  /** What Escape does in the composer once nothing in it needs the key. */
  escape?: () => void;
}

let current: CanvasComposerSlot | null = null;
const listeners = new Set<() => void>();
/** Chats whose composer can move to the canvas now, by mounted surfaces. */
const hosts = new Map<string, number>();

function notify(): void {
  for (const listener of listeners) listener();
}

function publish(next: CanvasComposerSlot | null): void {
  if (
    current === next ||
    (current && next && current.owner === next.owner && current.chatId === next.chatId && current.element === next.element)
  )
    return;
  current = next;
  notify();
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

/** Escape in this chat's composer: whether the canvas took it. */
export function escapeCanvasComposer(chatId: string | null | undefined): boolean {
  if (!chatId || current?.chatId !== chatId || !current.escape) return false;
  current.escape();
  return true;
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

/** Counts one mounted surface that can lend `chatId`'s composer; returns its
 * release. */
export function registerCanvasComposerHost(chatId: string): () => void {
  hosts.set(chatId, (hosts.get(chatId) ?? 0) + 1);
  notify();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = (hosts.get(chatId) ?? 1) - 1;
    if (left > 0) hosts.set(chatId, left);
    else hosts.delete(chatId);
    notify();
  };
}

/** Lends `chatId`'s composer while `available`: its conversation is shown and
 * writable, not a subagent tab or a read-only chat. */
export function useCanvasComposerHost(chatId: string | null | undefined, available: boolean): void {
  useEffect(() => (chatId && available ? registerCanvasComposerHost(chatId) : undefined), [chatId, available]);
}

/** Whether `chatId` has a composer that can move to the canvas. */
export function hasCanvasComposerHost(chatId: string | null | undefined): boolean {
  return Boolean(chatId) && hosts.has(chatId!);
}

export function useCanvasComposerHostAvailable(chatId: string | null | undefined): boolean {
  return useSyncExternalStore(subscribe, () => hasCanvasComposerHost(chatId));
}
