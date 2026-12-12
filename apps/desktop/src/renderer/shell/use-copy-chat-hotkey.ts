// ⌥⌘C → Copy the active chat's full transcript as Markdown.

import { useEffect } from "react";

import { handleShortcutLetter } from "../shared/lib/shortcut-letter";
import { useWorkspaceStore, type ChatThread } from "../state/store";
import { copyChatTranscript } from "./copy-chat-transcript";

export function handleCopyChatShortcut(
  event: KeyboardEvent,
  copy: () => void,
  signal?: AbortSignal,
): void {
  if (event.metaKey && event.altKey && !event.ctrlKey && !event.shiftKey && !event.repeat) {
    handleShortcutLetter(event, "c", copy, signal);
  }
}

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
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    const handler = (event: KeyboardEvent) => {
      const { activeChatId } = useWorkspaceStore.getState();
      if (!chatToCopy(useWorkspaceStore.getState())) return;
      handleCopyChatShortcut(event, () => {
        // An Option chord on a non-Latin layout resolves after a layout read;
        // copy only if the same chat is still active.
        if (useWorkspaceStore.getState().activeChatId === activeChatId) copyActiveChat();
      }, controller.signal);
    };
    window.addEventListener("keydown", handler);
    return () => {
      controller.abort();
      window.removeEventListener("keydown", handler);
    };
  }, [enabled]);
}
