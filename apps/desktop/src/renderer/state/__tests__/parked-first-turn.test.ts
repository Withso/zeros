// Messages sent before a new chat can run them are queue rows, not composer
// text: the composer stays free while they wait. Each Send is its own row, and
// the rows keep the order they were sent in.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useWorkspaceStore } from "../workspace-store";
import { MAX_PARKED_TURNS } from "../parked-turns";
import type { Action } from "../store";

const draft = (text: string) => ({ text, attachments: [], json: null });
const turn = (id: string, text: string) => ({ id, ...draft(text) });
const state = () => useWorkspaceStore.getState();
const dispatch = (action: Action) => state().dispatch(action);
const texts = () => state().parkedTurns.chat?.map(parked => parked.text);

describe("parked turns", () => {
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
      parkedTurns: {},
      retiredDraftChatIds: [],
    });
  });

  it("arms a seeded draft by moving it out of the composer into the first row", () => {
    dispatch({ type: "SET_CHAT_DRAFT", chatId: "chat", draft: draft("Fix the flaky upload test") });
    dispatch({ type: "REQUEST_AUTO_SEND", chatId: "chat" });
    expect(state().parkedTurns.chat).toEqual([{ id: expect.any(String), ...draft("Fix the flaky upload test") }]);
    expect(state().chatComposerDrafts.chat).toBeUndefined();
    expect(state().pendingAutoSend.chat).toEqual(expect.any(Number));
  });

  it("adds each Send while waiting as its own row, in order, and keeps the first arm's stamp", () => {
    dispatch({ type: "PARK_TURN", chatId: "chat", turn: turn("a", "Fix the flaky upload test") });
    const armedAt = state().pendingAutoSend.chat;
    dispatch({ type: "PARK_TURN", chatId: "chat", turn: turn("b", "Also check the retry path") });
    dispatch({ type: "PARK_TURN", chatId: "chat", turn: turn("c", "Then open a pull request") });
    expect(texts()).toEqual(["Fix the flaky upload test", "Also check the retry path", "Then open a pull request"]);
    expect(state().pendingAutoSend.chat).toBe(armedAt);
  });

  it("keeps the next draft when rows already wait: re-arming never moves it into a row", () => {
    dispatch({ type: "PARK_TURN", chatId: "chat", turn: turn("a", "first") });
    dispatch({ type: "CONSUME_AUTO_SEND", chatId: "chat" });
    dispatch({ type: "SET_CHAT_DRAFT", chatId: "chat", draft: draft("typing") });
    dispatch({ type: "REQUEST_AUTO_SEND", chatId: "chat" });
    expect(texts()).toEqual(["first"]);
    expect(state().chatComposerDrafts.chat).toEqual(draft("typing"));
    expect(state().pendingAutoSend.chat).toEqual(expect.any(Number));
  });

  it("keeps the rows when their arm is consumed, so messages that didn't send are never lost", () => {
    dispatch({ type: "PARK_TURN", chatId: "chat", turn: turn("a", "first") });
    dispatch({ type: "PARK_TURN", chatId: "chat", turn: turn("b", "second") });
    dispatch({ type: "CONSUME_AUTO_SEND", chatId: "chat" });
    expect(state().pendingAutoSend.chat).toBeUndefined();
    expect(texts()).toEqual(["first", "second"]);
  });

  it("removes only the row that was sent, edited or deleted, and keeps the others armed", () => {
    dispatch({ type: "PARK_TURN", chatId: "chat", turn: turn("a", "first") });
    dispatch({ type: "PARK_TURN", chatId: "chat", turn: turn("b", "second") });
    dispatch({ type: "PARK_TURN", chatId: "chat", turn: turn("c", "third") });
    dispatch({ type: "CLEAR_PARKED_TURN", chatId: "chat", id: "b" });
    expect(texts()).toEqual(["first", "third"]);
    expect(state().pendingAutoSend.chat).toEqual(expect.any(Number));
    dispatch({ type: "CLEAR_PARKED_TURN", chatId: "chat", id: "a" });
    dispatch({ type: "CLEAR_PARKED_TURN", chatId: "chat", id: "c" });
    // The last row takes its arm with it.
    expect(state().parkedTurns).toEqual({});
    expect(state().pendingAutoSend).toEqual({});
  });

  it("removes every row and the arm with its chat", () => {
    dispatch({ type: "PARK_TURN", chatId: "chat", turn: turn("a", "first") });
    dispatch({ type: "PARK_TURN", chatId: "chat", turn: turn("b", "second") });
    dispatch({ type: "DELETE_CHAT", id: "chat" });
    expect(state().parkedTurns).toEqual({});
    expect(state().pendingAutoSend).toEqual({});
  });

  it("bounds the rows a chat can hold", () => {
    for (let index = 0; index < MAX_PARKED_TURNS + 3; index++) {
      dispatch({ type: "PARK_TURN", chatId: "chat", turn: turn(`t${index}`, `message ${index}`) });
    }
    expect(texts()).toHaveLength(MAX_PARKED_TURNS);
    expect(texts()?.at(-1)).toBe(`message ${MAX_PARKED_TURNS - 1}`);
  });
});
