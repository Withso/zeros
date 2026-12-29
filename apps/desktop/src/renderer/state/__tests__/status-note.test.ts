import { describe, expect, it, vi } from "vitest";
import type { ChatRowWire } from "../../features/agent/agent-history-client";
import { sanitizeCachedChat } from "../chat-boot-cache";
import { ChatEngineMirror } from "../chat-engine-mirror";
import { chatsAheadOfEngine, reconcileChatSnapshot, samePersistedChat } from "../chat-reconciliation";
import { rowToThread, threadToRow } from "../chat-row-wire";
import { firstStatusNote, readStatusNote, type StatusNote } from "../status-note";
import type { ChatThread } from "../store";

const LOCAL = "/repo/worktree", CLOUD = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
const note = (extra: Partial<StatusNote> = {}): StatusNote => ({ text: "Which plan should I take?", waiting: true, turnId: "turn-1", at: 50, ...extra });
const row = (folder: string, extra: Partial<ChatRowWire> = {}): ChatRowWire => ({
  ...threadToRow(rowToThread({ id: "chat", folder, agentId: "claude", agentName: null, model: "m", effort: "high", permissionMode: "auto", lastModeId: null, prePlanModeId: null,
    fast: false, additionalDirectories: [], title: "Menu", createdAt: 1, updatedAt: 10, sessionId: null, pinned: false, archived: false, sourceChatId: null, kind: "chat" })), ...extra });
const chat = (folder: string, extra: Partial<ChatRowWire> = {}) => rowToThread(row(folder, extra));

describe("readStatusNote", () => {
  it("takes what the worker and the engine send, also for a stuck agent without a turn", () => {
    expect(readStatusNote(note())).toEqual(note());
    expect(readStatusNote({ ...note({ turnId: null }), later: 1 })).toEqual(note({ turnId: null }));
  });
  it("makes one short line of any text", () => {
    expect(readStatusNote(note({ text: "  Which\nplan\u0000\u202e now?\t " }))?.text).toBe("Which plan now?");
    expect(readStatusNote(note({ text: "x".repeat(60) }))?.text).toHaveLength(40);
    expect(readStatusNote(note({ text: "<b>Pick one</b>" }))?.text).toBe("<b>Pick one</b>");
  });
  it.each(["See https://example.com", "www.example.com", "mailto:a@b.co", "example.com/login", " \n ", ""])("refuses %j", text => {
    expect(readStatusNote(note({ text }))).toBeNull();
  });
  it("keeps a file's name", () => { expect(readStatusNote(note({ text: "Check src/index.ts" }))?.text).toBe("Check src/index.ts"); });
  it.each([undefined, null, "Pick one", { text: "a" }, { ...note(), waiting: "yes" }, { ...note(), at: Number.NaN }, { ...note(), turnId: "" }, { ...note(), turnId: 3 }])(
    "refuses a value that isn't one: %j", value => { expect(readStatusNote(value)).toBeNull(); });
});

it("shows what waits for the person first, then the newest", () => {
  const working = note({ waiting: false, at: 90 }), old = note({ at: 10 }), fresh = note({ at: 20 });
  expect(firstStatusNote([working, old, fresh])).toBe(fresh);
  expect(firstStatusNote([working, note({ waiting: false, at: 80 })])).toBe(working);
  expect(firstStatusNote([])).toBeNull();
});

describe.each([["Local", LOCAL], ["Cloud", CLOUD]])("a status on a %s chat's row", (_, folder) => {
  const confirmed = [CLOUD];

  it("changes nothing for a sender without the field", () => {
    expect(chat(folder)).not.toHaveProperty("statusNote");
    expect(chat(folder, { statusNote: null })).toEqual(chat(folder));
    const list = [chat(folder)];
    expect(reconcileChatSnapshot(list, [chat(folder)], [], confirmed)).toEqual({ chats: list, rowsToPush: [], removedIds: [] });
  });

  it("arrives and ends without a newer updatedAt, and is never written back", () => {
    const before = [chat(folder)], noted = chat(folder, { statusNote: note() });
    const arrived = reconcileChatSnapshot(before, [noted], [], confirmed);
    expect(arrived.chats[0]!.statusNote).toEqual(note());
    expect(arrived.rowsToPush).toEqual([]);
    expect(threadToRow(noted)).not.toHaveProperty("statusNote");
    const ended = reconcileChatSnapshot(arrived.chats, [chat(folder)], [], confirmed);
    expect(ended.chats[0]!.statusNote).toBeUndefined();
    expect(ended.rowsToPush).toEqual([]);
    expect(samePersistedChat(noted, chat(folder))).toBe(false);
  });

  it("doesn't push a chat that differs only in its status", () => {
    expect(chatsAheadOfEngine([chat(folder, { statusNote: note() })], new Map([["chat", chat(folder)]]))).toEqual([]);
    expect(chatsAheadOfEngine([chat(folder, { statusNote: note(), title: "Side menu" })], new Map([["chat", chat(folder)]]))).toHaveLength(1);
  });

  it("follows the sender's status while a newer name from here is on its way", () => {
    const renamed = { ...chat(folder), title: "Side menu", updatedAt: 20 };
    const result = reconcileChatSnapshot([renamed], [chat(folder, { statusNote: note() })], [], confirmed);
    expect(result.chats[0]).toMatchObject({ title: "Side menu", statusNote: note() });
    expect(result.rowsToPush.map(threadToRow)).toEqual([threadToRow(renamed)]);
    expect(reconcileChatSnapshot(result.chats, [chat(folder)], [], confirmed).chats[0]!.statusNote).toBeUndefined();
  });

  it("sends a rename once, with no status in it", async () => {
    const persist = vi.fn(async (_rows: ChatThread[]) => {});
    const mirror = new ChatEngineMirror({ persist, deleteChat: async () => {}, hasPendingEdit: () => false, canSyncCloud: () => true, metrics: { pushed: () => {} }, warn: () => {} });
    const { chats } = mirror.reconcile([], { chats: [row(folder, { statusNote: note() })], chatDeletions: [], confirmedCloudWorkspaces: confirmed });
    mirror.pushAhead(chats);
    expect(persist).not.toHaveBeenCalled();
    const renamed = [{ ...chats[0]!, title: "Side menu", updatedAt: 20 }];
    mirror.pushAhead(renamed);
    mirror.pushAhead(renamed);
    expect(persist).toHaveBeenCalledTimes(1);
    expect(persist.mock.calls[0]![0].map(threadToRow)[0]).not.toHaveProperty("statusNote");
  });

  it("is there again after a restart, checked once more", () => {
    const saved = JSON.parse(JSON.stringify(chat(folder, { statusNote: note() })));
    expect(sanitizeCachedChat(saved)?.statusNote).toEqual(note());
    expect(sanitizeCachedChat({ ...saved, statusNote: { ...note(), text: "https://example.com" } })).not.toHaveProperty("statusNote");
    expect(sanitizeCachedChat(JSON.parse(JSON.stringify(chat(folder))))).not.toHaveProperty("statusNote");
  });
});
