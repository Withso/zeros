import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let values: Map<string, string>;
beforeEach(() => {
  values = new Map();
  (globalThis as { localStorage?: Storage }).localStorage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => void values.set(key, String(value)),
    removeItem: (key) => void values.delete(key),
    clear: () => values.clear(),
    key: () => null,
    length: 0,
  };
});
afterEach(() => {
  delete (globalThis as { localStorage?: Storage }).localStorage;
});

async function fresh() {
  vi.resetModules();
  const style = await import("../chat-output-style");
  const settings = await import("../reliability-settings");
  const catalog = await import("../model-catalog");
  return { ...style, ...settings, ...catalog };
}

describe("chat output style", () => {
  it("keeps the style a chat started with when the setting changes", async () => {
    const { outputStyleForChat, setClaudeOutputStyle, envForChat } = await fresh();
    setClaudeOutputStyle("Concise");
    expect(outputStyleForChat("chat-a")).toBe("Concise");
    setClaudeOutputStyle("Learning");
    expect(outputStyleForChat("chat-a")).toBe("Concise");
    expect(outputStyleForChat("chat-b")).toBe("Learning");
    const chat = { id: "chat-a", agentId: "claude", model: null, effort: "medium" } as never;
    expect(envForChat(chat).ZEROS_CLAUDE_OUTPUT_STYLE).toBe("Concise");
  });

  it("drops the oldest chats past the limit", async () => {
    const { outputStyleForChat, setClaudeOutputStyle, MAX_CHAT_OUTPUT_STYLES } = await fresh();
    setClaudeOutputStyle("Concise");
    for (let i = 0; i <= MAX_CHAT_OUTPUT_STYLES; i += 1) outputStyleForChat(`chat-${i}`);
    setClaudeOutputStyle("Learning");
    expect(outputStyleForChat("chat-0")).toBe("Learning");
    expect(outputStyleForChat(`chat-${MAX_CHAT_OUTPUT_STYLES}`)).toBe("Concise");
  });
});
