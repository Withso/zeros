// ⌥⌘↵ forks the active agent chat through its latest finished turn.
import { describe, expect, it } from "vitest";

import type { ChatThread } from "../../state/store";
import { chatToFork, isForkChatShortcut } from "../use-fork-chat-hotkey";

const key = (over: Partial<KeyboardEvent> = {}) => ({
  key: "Enter", metaKey: true, altKey: true, ctrlKey: false, shiftKey: false, repeat: false,
  defaultPrevented: false, isComposing: false, ...over,
}) as KeyboardEvent;

describe("fork chat hotkey", () => {
  it("answers Option-Command-Return only", () => {
    expect(isForkChatShortcut(key())).toBe(true);
    for (const over of [{ altKey: false }, { metaKey: false }, { shiftKey: true }, { ctrlKey: true },
      { repeat: true }, { defaultPrevented: true }, { isComposing: true }, { key: "a" }]) {
      expect(isForkChatShortcut(key(over))).toBe(false);
    }
  });

  it("forks the active agent chat on the workspace page", () => {
    const chats = [{ id: "a" }, { id: "t", kind: "terminal" }, { id: "x", archived: true }] as ChatThread[];
    expect(chatToFork({ activePage: "workspace", activeChatId: "a", chats })?.id).toBe("a");
    expect(chatToFork({ activePage: "home", activeChatId: "a", chats })).toBeNull();
    expect(chatToFork({ activePage: "workspace", activeChatId: "t", chats })).toBeNull();
    expect(chatToFork({ activePage: "workspace", activeChatId: "x", chats })).toBeNull();
    expect(chatToFork({ activePage: "workspace", activeChatId: null, chats })).toBeNull();
  });
});
