// ⌥⌘T → Add child session of the active Local chat.

import { useEffect } from "react";

import { addChildSession } from "../features/agent/add-child-session";
import { sessionViewChatId } from "../features/agent/side-chat";
import { handleShortcutLetter } from "../shared/lib/shortcut-letter";
import { useWorkspaceDispatch, useWorkspaceStore, type ChatThread } from "../state/store";

export function handleAddChildSessionShortcut(
  event: KeyboardEvent,
  add: () => void,
  signal?: AbortSignal,
): void {
  if (event.metaKey && event.altKey && !event.ctrlKey && !event.shiftKey && !event.repeat) {
    handleShortcutLetter(event, "t", add, signal);
  }
}

/** The session ⌥⌘T adds a child to: the focused chat, or, while a side chat
 *  has focus, the chat column's own session, as the ⋯ menu does. */
export function childSessionParentFor(chats: readonly ChatThread[], activeChatId: string | null): ChatThread | null {
  const active = chats.find((chat) => chat.id === activeChatId);
  if (!active) return null;
  const id = sessionViewChatId(chats, active.id, active.folder);
  return chats.find((chat) => chat.id === id) ?? null;
}

export function useAddChildSessionHotkey(enabled: boolean): void {
  const dispatch = useWorkspaceDispatch();
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    const handler = (event: KeyboardEvent) => {
      const { activeChatId } = useWorkspaceStore.getState();
      if (!activeChatId) return;
      handleAddChildSessionShortcut(event, () => {
        const current = useWorkspaceStore.getState();
        if (current.activeChatId !== activeChatId) return;
        const parent = childSessionParentFor(current.chats, activeChatId);
        if (parent) addChildSession(parent, { publishChat: (chat) => dispatch({ type: "ADD_CHAT", chat }) });
      }, controller.signal);
    };
    window.addEventListener("keydown", handler);
    return () => {
      controller.abort();
      window.removeEventListener("keydown", handler);
    };
  }, [dispatch, enabled]);
}
