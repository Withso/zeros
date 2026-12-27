// ⌥⌘T → Add child session of the active Local chat.

import { useRef } from "react";

import { addChildSession } from "../features/agent/add-child-session";
import { sessionViewChatId } from "../features/agent/side-chat";
import { useShortcut } from "../state/shortcuts";
import { useWorkspaceDispatch, useWorkspaceStore, type ChatThread } from "../state/store";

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
  // An Option chord can wait for the keyboard layout: add only to the chat it was pressed in.
  const pressedIn = useRef<string | null>(null);
  useShortcut("add-child-session", () => {
    const { chats, activeChatId } = useWorkspaceStore.getState();
    if (activeChatId !== pressedIn.current) return;
    const parent = childSessionParentFor(chats, activeChatId);
    if (parent) addChildSession(parent, { publishChat: (chat) => dispatch({ type: "ADD_CHAT", chat }) });
  }, {
    enabled,
    once: true,
    when: () => {
      pressedIn.current = useWorkspaceStore.getState().activeChatId;
      return pressedIn.current !== null;
    },
  });
}
