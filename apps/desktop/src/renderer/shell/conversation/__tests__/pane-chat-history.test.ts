import { beforeEach, describe, expect, it } from "vitest";
import { previousPaneChat, recordPaneChat, resetPaneChatHistoryForTests } from "../pane-chat-history";

describe("pane chat history", () => {
  beforeEach(() => resetPaneChatHistoryForTests());

  it("returns the chat viewed before the closing one in the same pane", () => {
    for (const id of ["c", "a"]) recordPaneChat("/w", "main", id);
    expect(previousPaneChat("/w", "main", "a", ["a", "b", "c"])).toBe("c");
  });

  it("skips chats no longer open in the pane and is scoped by workspace and pane", () => {
    for (const id of ["b", "c", "a"]) recordPaneChat("/w", "main", id);
    recordPaneChat("/w", "right", "d");
    recordPaneChat("/other", "main", "e");
    expect(previousPaneChat("/w", "main", "a", ["a", "b"])).toBe("b");
    expect(previousPaneChat("/w", "main", "a", ["a"])).toBeNull();
    expect(previousPaneChat("/w", "right", "d", ["d", "a"])).toBeNull();
  });

  it("stays bounded", () => {
    for (let i = 0; i < 100; i++) recordPaneChat("/w", "main", `chat-${i}`);
    expect(previousPaneChat("/w", "main", "chat-99", ["chat-0", "chat-99"])).toBeNull();
    expect(previousPaneChat("/w", "main", "chat-99", ["chat-98", "chat-99"])).toBe("chat-98");
  });
});
