// ⌥⌘↵ → Fork the active chat into a new tab through its latest finished turn.

import { useEffect } from "react";

import { canForkChat, forkChatFromLatestTurn } from "../features/agent/fork-chat-tab";
import { useWorkspaceStore, type ChatThread } from "../state/store";

export function isForkChatShortcut(event: Pick<KeyboardEvent,
  "key" | "metaKey" | "altKey" | "ctrlKey" | "shiftKey" | "repeat" | "defaultPrevented" | "isComposing">): boolean {
  return event.key === "Enter" && event.metaKey && event.altKey && !event.ctrlKey && !event.shiftKey &&
    !event.repeat && !event.defaultPrevented && !event.isComposing;
}

/** The chat ⌥⌘↵ forks: the active, open agent chat on the workspace page. */
export function chatToFork(state: {
  activePage: string;
  activeChatId: string | null;
  chats: readonly ChatThread[];
}): ChatThread | null {
  if (state.activePage !== "workspace" || !state.activeChatId) return null;
  const chat = state.chats.find((row) => row.id === state.activeChatId);
  return chat && chat.kind !== "terminal" && !chat.archived ? chat : null;
}

export function useForkChatHotkey(enabled: boolean): void {
  useEffect(() => {
    if (!enabled) return;
    const handler = (event: KeyboardEvent) => {
      if (!isForkChatShortcut(event)) return;
      const chat = chatToFork(useWorkspaceStore.getState());
      if (!chat || !canForkChat(chat)) return;
      event.preventDefault();
      forkChatFromLatestTurn(chat);
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [enabled]);
}
