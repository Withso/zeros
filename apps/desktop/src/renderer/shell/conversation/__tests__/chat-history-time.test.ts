import { describe, expect, it } from "vitest";
import { chatHistoryActivityAt } from "../chat-history";

describe("chat history times", () => {
  // Closing a chat stamps updatedAt with the close time; the menu shows when
  // the chat was last used instead.
  it("uses the chat's last message time when known", () => {
    const summaries = [{ chatId: "c1", lastMessageAt: 1_000 }, { chatId: "c2", lastMessageAt: 2_000 }];
    expect(chatHistoryActivityAt({ id: "c1", updatedAt: 99_000 }, summaries)).toBe(1_000);
  });

  it("falls back to updatedAt when the chat has no summary", () => {
    expect(chatHistoryActivityAt({ id: "c3", updatedAt: 99_000 }, [])).toBe(99_000);
  });

  it("falls back when the summary has no visible message time", () => {
    expect(chatHistoryActivityAt({ id: "c1", updatedAt: 99_000 }, [{ chatId: "c1", lastMessageAt: 0 }])).toBe(99_000);
  });
});
