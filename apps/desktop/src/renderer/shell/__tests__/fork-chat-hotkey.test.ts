// ⌥⌘↵ forks the active agent chat through its latest finished turn.
import { describe, expect, it } from "vitest";

import type { ChatThread } from "../../state/store";
import { chatToFork } from "../use-fork-chat-hotkey";

describe("fork chat hotkey", () => {
  it("forks the active agent chat on the workspace page", () => {
    const chats = [{ id: "a" }, { id: "t", kind: "terminal" }, { id: "x", archived: true }] as ChatThread[];
    expect(chatToFork({ activePage: "workspace", activeChatId: "a", chats })?.id).toBe("a");
    expect(chatToFork({ activePage: "home", activeChatId: "a", chats })).toBeNull();
    expect(chatToFork({ activePage: "workspace", activeChatId: "t", chats })).toBeNull();
    expect(chatToFork({ activePage: "workspace", activeChatId: "x", chats })).toBeNull();
    expect(chatToFork({ activePage: "workspace", activeChatId: null, chats })).toBeNull();
  });
});
