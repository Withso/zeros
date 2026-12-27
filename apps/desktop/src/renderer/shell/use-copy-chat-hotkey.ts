// ⌥⌘C → Copy the active chat's full transcript as Markdown.

import { useRef } from "react";

import { useShortcut } from "../state/shortcuts";
import { useWorkspaceStore, type ChatThread } from "../state/store";
import { copyChatTranscript } from "./copy-chat-transcript";

/** The chat ⌥⌘C copies. Terminal tabs have no agent transcript, so their
 *  menu has no copy items either. */
export function chatToCopy(state: {
  activePage: string;
  activeChatId: string | null;
  chats: readonly ChatThread[];
}): ChatThread | null {
  if (state.activePage !== "workspace" || !state.activeChatId) return null;
  const chat = state.chats.find((row) => row.id === state.activeChatId);
  return chat && chat.kind !== "terminal" ? chat : null;
}

/** Copies the active chat as the "Copy full transcript" menu item does. */
export function copyActiveChat(): void {
  const chat = chatToCopy(useWorkspaceStore.getState());
  if (!chat) return;
  void copyChatTranscript(chat.id, "full", {
    title: chat.title,
    folder: chat.folder,
    exportedAt: Date.now(),
  });
}

export function useCopyChatHotkey(enabled: boolean): void {
  // An Option chord can wait for the keyboard layout: copy only the chat it was pressed in.
  const pressedIn = useRef<string | null>(null);
  useShortcut("copy-chat", () => {
    if (useWorkspaceStore.getState().activeChatId === pressedIn.current) copyActiveChat();
  }, {
    enabled,
    once: true,
    when: () => {
      const state = useWorkspaceStore.getState();
      pressedIn.current = state.activeChatId;
      return chatToCopy(state) !== null;
    },
  });
}
