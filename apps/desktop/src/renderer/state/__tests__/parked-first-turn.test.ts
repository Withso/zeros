// A first turn parked before its chat can run it is a queue row, not composer
// text: the composer stays free for the next message while the row waits.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useWorkspaceStore } from "../workspace-store";
import type { Action } from "../store";

const draft = (text: string) => ({ text, attachments: [], json: null });
const state = () => useWorkspaceStore.getState();
const dispatch = (action: Action) => state().dispatch(action);

describe("parked first turns", () => {
  afterEach(() => vi.unstubAllGlobals());
  beforeEach(() => {
    const values = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => void values.set(key, value),
      removeItem: (key: string) => void values.delete(key),
    });
    vi.stubGlobal("window", { setTimeout: () => 0, clearTimeout: () => {}, addEventListener: () => {} });
    useWorkspaceStore.setState({
      chats: [{ id: "chat", folder: "/projects/app", title: "Untitled", createdAt: 1, updatedAt: 1, agentId: "codex",
        agentName: "Codex", model: null, effort: "high", permissionMode: "auto" }],
      chatComposerDrafts: {},
      pendingAutoSend: {},
      parkedFirstTurns: {},
      retiredDraftChatIds: [],
    });
  });

  it("arms a seeded draft by moving it out of the composer into the parked turn", () => {
    dispatch({ type: "SET_CHAT_DRAFT", chatId: "chat", draft: draft("Fix the flaky upload test") });
    dispatch({ type: "REQUEST_AUTO_SEND", chatId: "chat" });
    expect(state().parkedFirstTurns.chat).toEqual(draft("Fix the flaky upload test"));
    expect(state().chatComposerDrafts.chat).toBeUndefined();
    expect(state().pendingAutoSend.chat).toEqual(expect.any(Number));
  });

  it("keeps the next draft when a turn is already parked, and keeps the first arm's stamp", () => {
    dispatch({ type: "PARK_FIRST_TURN", chatId: "chat", draft: draft("first") });
    const armedAt = state().pendingAutoSend.chat;
    dispatch({ type: "SET_CHAT_DRAFT", chatId: "chat", draft: draft("Also check the retry path") });
    dispatch({ type: "REQUEST_AUTO_SEND", chatId: "chat" });
    dispatch({ type: "PARK_FIRST_TURN", chatId: "chat", draft: draft("first, then more") });
    expect(state().pendingAutoSend.chat).toBe(armedAt);
    expect(state().parkedFirstTurns.chat).toEqual(draft("first, then more"));
  });

  it("keeps the row when its arm is consumed, so a turn that didn't send is never lost", () => {
    dispatch({ type: "PARK_FIRST_TURN", chatId: "chat", draft: draft("first") });
    dispatch({ type: "CONSUME_AUTO_SEND", chatId: "chat" });
    expect(state().pendingAutoSend.chat).toBeUndefined();
    expect(state().parkedFirstTurns.chat).toEqual(draft("first"));
    // Retry re-arms the same turn without touching the composer.
    dispatch({ type: "SET_CHAT_DRAFT", chatId: "chat", draft: draft("typing") });
    dispatch({ type: "REQUEST_AUTO_SEND", chatId: "chat" });
    expect(state().parkedFirstTurns.chat).toEqual(draft("first"));
    expect(state().chatComposerDrafts.chat).toEqual(draft("typing"));
  });

  it("removes the row and its arm when it is sent or deleted, and with its chat", () => {
    dispatch({ type: "PARK_FIRST_TURN", chatId: "chat", draft: draft("first") });
    dispatch({ type: "CLEAR_PARKED_FIRST_TURN", chatId: "chat" });
    expect(state().parkedFirstTurns).toEqual({});
    expect(state().pendingAutoSend).toEqual({});
    dispatch({ type: "PARK_FIRST_TURN", chatId: "chat", draft: draft("again") });
    dispatch({ type: "DELETE_CHAT", id: "chat" });
    expect(state().parkedFirstTurns).toEqual({});
    expect(state().pendingAutoSend).toEqual({});
  });
});
