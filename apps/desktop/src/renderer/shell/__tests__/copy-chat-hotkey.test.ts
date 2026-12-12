// ⌥⌘C copies the active chat's full transcript through the menu's function.
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  copyChatTranscript: vi.fn(),
  state: {
    activePage: "workspace",
    activeChatId: null as string | null,
    chats: [] as ChatThread[],
  },
}));

vi.mock("../copy-chat-transcript", () => ({ copyChatTranscript: mocks.copyChatTranscript }));
vi.mock("../../state/store", () => ({
  useWorkspaceStore: { getState: () => mocks.state },
}));

import type { ChatThread } from "../../state/store";
import { chatToCopy, copyActiveChat, handleCopyChatShortcut } from "../use-copy-chat-hotkey";

function chat(id: string, folder: string, kind?: ChatThread["kind"]): ChatThread {
  return { id, folder, kind, title: `Chat ${id}` } as ChatThread;
}

beforeEach(() => {
  mocks.copyChatTranscript.mockReset();
  mocks.state.activePage = "workspace";
  mocks.state.activeChatId = null;
  mocks.state.chats = [];
});

describe("copy chat hotkey", () => {
  it("answers ⌥⌘C only", () => {
    const key = { metaKey: true, altKey: true, ctrlKey: false, shiftKey: false, code: "KeyC", key: "c" };
    const copy = vi.fn();
    for (const modifiers of [{}, { shiftKey: true }, { altKey: false }, { ctrlKey: true }, { repeat: true }, { key: "t", code: "KeyT" }]) {
      const event = Object.assign(new Event("keydown", { cancelable: true }), key, modifiers) as KeyboardEvent;
      handleCopyChatShortcut(event, copy);
    }
    expect(copy).toHaveBeenCalledTimes(1);
  });

  it("copies the active Local or cloud chat's full transcript", () => {
    for (const row of [chat("local", "/repo"), chat("cloud", "cloud://org-a/ws")]) {
      mocks.copyChatTranscript.mockReset();
      mocks.state.chats = [row];
      mocks.state.activeChatId = row.id;
      copyActiveChat();
      expect(mocks.copyChatTranscript).toHaveBeenCalledWith(row.id, "full", {
        title: row.title,
        folder: row.folder,
        exportedAt: expect.any(Number),
      });
    }
  });

  it("copies nothing without an active agent chat on the workspace page", () => {
    mocks.state.chats = [chat("term", "/repo", "terminal"), chat("a", "/repo")];
    mocks.state.activeChatId = "term";
    expect(chatToCopy(mocks.state)).toBeNull();
    mocks.state.activeChatId = "missing";
    expect(chatToCopy(mocks.state)).toBeNull();
    mocks.state.activeChatId = "a";
    mocks.state.activePage = "settings";
    expect(chatToCopy(mocks.state)).toBeNull();
    copyActiveChat();
    expect(mocks.copyChatTranscript).not.toHaveBeenCalled();
    mocks.state.activePage = "workspace";
    expect(chatToCopy(mocks.state)?.id).toBe("a");
  });
});
