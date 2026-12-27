// ⌥⌘↵ → Fork the active chat into a new tab through its latest finished turn.

import { canForkChat, forkChatFromLatestTurn } from "../features/agent/fork-chat-tab";
import { useShortcut } from "../state/shortcuts";
import { useWorkspaceStore, type ChatThread } from "../state/store";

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
  useShortcut("fork-chat", () => {
    const chat = chatToFork(useWorkspaceStore.getState());
    if (!chat || !canForkChat(chat)) return false;
    forkChatFromLatestTurn(chat);
  }, { enabled, once: true });
}
