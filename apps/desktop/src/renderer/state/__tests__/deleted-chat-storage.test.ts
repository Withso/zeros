import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const io = vi.hoisted(() => {
  const storage = new Map<string, string>();
  const localStorage = { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => { storage.set(key, value); },
    removeItem: (key: string) => { storage.delete(key); }, get length() { return storage.size; }, key: (at: number) => [...storage.keys()][at] ?? null };
  vi.stubGlobal("localStorage", localStorage);
  vi.stubGlobal("window", { setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {}, addEventListener: () => {},
    removeEventListener: () => {}, dispatchEvent: () => true, localStorage });
  return { discard: vi.fn(async (_ids: readonly string[]) => {}) };
});
vi.mock("../../features/agent/attachment-sources", async original => ({
  ...await original<typeof import("../../features/agent/attachment-sources")>(), discardAttachmentSources: io.discard,
}));

import { createMemoryLocalQueueJournal, setLocalQueueJournalForTests, type LocalQueueJournal } from "../../features/agent/local-queue-journal";
import type { ChatSnapshotWire } from "../../platform/bridge/workspace-bridge";
import { ChatEngineMirror } from "../chat-engine-mirror";
import { threadToRow } from "../chat-row-wire";
import { useWorkspaceStore, type ChatThread } from "../store";

// The app's own handler of a confirmed chat list, against the real store.
const file = new URL("../../app-shell.tsx", import.meta.url);
const ast = ts.createSourceFile(file.pathname, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let handler = "";
(function visit(node: ts.Node): void {
  if (ts.isPropertyAssignment(node) && node.name.getText(ast) === "onSnapshot") handler = node.initializer.getText(ast);
  ts.forEachChild(node, visit);
})(ast);
expect(handler).not.toBe("");
const handlerCode = ts.transpileModule(`globalThis.onSnapshot = ${handler};`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

const cloudFolder = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
const cloudChat = "cloud:11111111-1111-4111-8111-111111111111:22222222-2222-4222-8222-222222222222:chat";
const chat = (id: string, folder = "/missing"): ChatThread =>
  ({ id, folder, title: id, archived: false, createdAt: 1, updatedAt: 1, agentId: "codex", agentName: "Codex", model: null, effort: "high", permissionMode: "auto" });
const source = (id: string) => Buffer.from(id).toString("hex").padEnd(36, "0");
const draft = (id: string) => ({ text: `draft of ${id}`, attachments: [{ id: "a", kind: "image" as const, name: "a.png", size: 1, mimeType: "image/png", data: "",
  validation: { ok: true as const }, sourceRecoveryId: source(id) }], json: null });
const waiting = (id: string) => [{ bubbleId: `${id}-1`, text: `waiting in ${id}`, createdAt: 1 }];

let journal: LocalQueueJournal;
const store = () => useWorkspaceStore.getState();
async function open(...chats: ChatThread[]) {
  store().dispatch({ type: "MERGE_CHATS", chats });
  for (const { id } of chats) {
    store().dispatch({ type: "PARK_TURN", chatId: id, turn: { ...draft(`parked-${id}`), id: "p" } });
    store().dispatch({ type: "SET_CHAT_DRAFT", chatId: id, draft: draft(id) });
    store().dispatch({ type: "SET_EDIT_DRAFT", chatId: id, messageId: "m",
      stash: { text: "edited", newAttachments: draft(`edit-${id}`).attachments, keptOriginals: [] } });
    store().dispatch({ type: "SET_QUEUED_EDIT", chatId: id, edit: { messageId: `${id}-1`, said: `waiting in ${id}`, from: null, draft: draft(`changed-${id}`) } });
    await journal.write(id, waiting(id));
  }
}
const kept = async (id: string) => ({
  draft: id in store().chatComposerDrafts, edit: `${id}:m` in store().editComposerDrafts, send: id in store().pendingAutoSend,
  parked: id in store().parkedTurns, waiting: (await journal.read(id)).entries.length > 0,
  changing: id in store().queuedEdits,
});
const everything = { draft: true, edit: true, send: true, parked: true, waiting: true, changing: true };
const nothing = { draft: false, edit: false, send: false, parked: false, waiting: false, changing: false };

function receive(snapshot: ChatSnapshotWire) {
  const mirror = new ChatEngineMirror({ persist: async () => {}, hasPendingEdit: () => false, canSyncCloud: () => true, metrics: { pushed: () => {} }, warn: () => {} });
  const context = vm.createContext({ mirror, useWorkspaceStore, dispatch: store().dispatch, cacheGeneration: 0, accountPresentationGeneration: () => 0,
    persistWorkspaceChatCache: () => {}, CHATS_STORAGE_KEY: "", CHATS_BACKUP_KEY: "", CHATS_TOMBSTONE_KEY: "", setSetting: () => {},
    isCloudWorkspace: () => false, isRemoteDestinationValue: () => false, resolveBootActiveChatId: () => null, pushRowsToEngine: () => {},
    pruneScrollPositions: () => {}, localTranscriptCache: { retain: () => {} }, retainTranscriptSummaries: () => {}, retainKnownEmptyLocalChats: () => {} });
  vm.runInContext(handlerCode, context);
  (context.onSnapshot as (value: ChatSnapshotWire) => void)(snapshot);
}

beforeEach(() => {
  setLocalQueueJournalForTests(journal = createMemoryLocalQueueJournal());
  io.discard.mockClear();
});
afterEach(() => {
  setLocalQueueJournalForTests(null);
  useWorkspaceStore.setState(useWorkspaceStore.getInitialState(), true);
});

it("drops the draft, the waiting messages and their saved files of a chat that the engine deleted", async () => {
  await open(chat("gone"), chat("kept", "/repo"));
  expect(await kept("gone")).toEqual(everything);
  receive({ chats: [threadToRow(chat("kept", "/repo"))], chatDeletions: ["gone"] });
  expect(store().chats.map(item => item.id)).toEqual(["kept"]);
  await vi.waitFor(async () => expect(await kept("gone")).toEqual(nothing));
  expect(await kept("kept")).toEqual(everything);
  expect(io.discard.mock.calls.flatMap(([ids]) => ids).sort()).toEqual([source("changed-gone"), source("edit-gone"), source("gone"), source("parked-gone")]);
  // What the closing editor still hands over does not come back.
  store().dispatch({ type: "SET_CHAT_DRAFT", chatId: "gone", draft: draft("gone") });
  store().dispatch({ type: "SET_QUEUED_EDIT", chatId: "gone", edit: { messageId: "gone-1", said: "", from: null, draft: draft("gone") } });
  expect(await kept("gone")).toEqual(nothing);
});

it("does the same for a chat that a removed repository takes along", async () => {
  await open(chat("gone"), chat("kept", "/repo"));
  expect(await kept("gone")).toEqual(everything);
  store().dispatch({ type: "DELETE_CHAT", id: "gone" });
  await vi.waitFor(async () => expect(await kept("gone")).toEqual(nothing));
  expect(await kept("kept")).toEqual(everything);
  expect(io.discard.mock.calls.flatMap(([ids]) => ids).sort()).toEqual([source("changed-gone"), source("edit-gone"), source("gone"), source("parked-gone")]);
});

it("keeps everything of a chat that is only missing from the list, and of a Cloud chat", async () => {
  await open(chat("missing"), chat(cloudChat, cloudFolder));
  receive({ chats: [], chatDeletions: [], confirmedCloudWorkspaces: [cloudFolder] });
  receive({ chats: [], chatDeletions: [cloudChat], confirmedCloudWorkspaces: [cloudFolder], confirmedLocalChats: false });
  await new Promise(resolve => setTimeout(resolve));
  expect(await kept("missing")).toEqual(everything);
  expect(await kept(cloudChat)).toMatchObject({ draft: true, send: true, parked: true });
  expect(io.discard).not.toHaveBeenCalled();
});
