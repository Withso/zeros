import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { remoteScopedId } from "@zeros/protocol/remote-host";
import { decodeStoredAgentMessage, isUserTurnMessage, type AgentMessage, type AgentTextMessage } from "@zeros/protocol/agent-messages";
import type { RemoteHistoryChangesParams, RemoteHistoryParams } from "@zeros/protocol/remote-history";
import { REMOTE_BASE_OPERATIONS } from "@zeros/protocol/remote-operation-catalog";
import { closeZerosDb, setZerosDbPathForTesting } from "../../../../engine/db";
import { clearChatMessages, truncateChatMessagesFrom, upsertChatMessagesBulk } from "../../../../engine/db/messages";
import { CredentialTripwire } from "../../../../engine/host/credential-tripwire";
import { StoredChatHistory } from "../../../../engine/host/stored-history";
import type { RunningTurn } from "../../../../engine/host/stored-history-row";
import { ATTACHMENT_READS, withFiles, type MessageFile } from "../../../../../shared/remote-attachment-contract";
import { RemoteHostBridge, type RemoteHostCommands, type RemoteHostView } from "../remote-host-bridge";
import type { RemotePrompt } from "../remote-transcripts";
import { remoteRouter, setRemoteRouter, onRemoteRouterChange } from "../remote-router";
import { bridgeMessageSearch, bridgeMessageWindowOlder, bridgeMessageWindowSnapshot } from "../workspace-bridge";
import type { PersistedMessageWire } from "../../../features/agent/agent-history-client";
import { WorkspaceRuntimeClient, type CloudPeer } from "../workspace-runtime-client";
import { gated } from "./main-gate";

const HOST = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const target = { hostId: HOST, workspaceId: randomUUID() };
const hostScope = { workspaceId: target.workspaceId, nativeWorkspaceId: "ws_123abc-main", bindingGeneration: 3 };
const view = (change: Partial<RemoteHostView> = {}): RemoteHostView => ({
  hostId: HOST, name: "studio", hostKeyFingerprint: "SHA256:host", sshKeyFingerprint: null, lastSeen: null, repositoryLabels: {}, connected: true, state: null,
  grant: { repositories: { web: ["read"] } }, pairing: "a".repeat(32), ...change,
});

let dir: string;
const ends: (() => void)[] = [];
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  dir = mkdtempSync(join(tmpdir(), "z-hist-"));
  setZerosDbPathForTesting(join(dir, "zeros.db"));
});
afterEach(() => {
  setRemoteRouter(null);
  for (const end of ends.splice(0)) end();
  vi.useRealTimers();
  closeZerosDb();
  setZerosDbPathForTesting(null);
  rmSync(dir, { recursive: true, force: true });
});

/** The host's own history store, answering this window's bridge. */
function setup(change: Partial<RemoteHostView> = {}, takesFiles = false) {
  const CHAT = randomUUID(), chatKey = (chatId = CHAT) => remoteScopedId(target, chatId);
  let stream = "", count = 0, hold: Promise<void> | undefined, member = true, held: unknown[] | undefined;
  const order = { bootId: randomUUID(), sequence: 1 };
  const deliver = (event: unknown) => {
    if (held) return void held.push(event);
    count += 1;
    bridge.apply({ kind: "event", hostId: HOST, stream, seq: count, order, event } as never);
  };
  const interruptions = new Map<string, "restart" | "recovered">();
  let running: RunningTurn | undefined;
  const connect = () => {
    const history = new StoredChatHistory({
      resolve: (_workspace, id) => ({ localId: id, checkout: "/Users/dev/notes", home: "/Users/dev", running }),
      tripwire: new CredentialTripwire(), notify: event => { if (history === store) deliver(event); },
    });
    history.interruption = id => interruptions.get(id);
    ends.push(() => history.close());
    return history;
  };
  let store = connect();
  /** What came with the messages of paired devices, by the operation that sent each. */
  const sent = new Map<string, MessageFile[]>();
  let filesFail = false, holdFiles: Promise<void> | undefined;
  const read = vi.fn(async (_host: string, operation: string, _destination: unknown, params: unknown): Promise<{ ok: boolean; reason?: string; result?: unknown }> => {
    if (operation === "chats.attachments") await holdFiles;
    if (operation === "chats.attachments" && !ATTACHMENT_READS[operation].params.safeParse(params).success) return { ok: false, reason: "invalid-params" };
    if (operation === "chats.attachments" && takesFiles) return filesFail ? { ok: false, reason: "busy" } : { ok: true, result: {
      messages: (params as { operationIds: string[] }).operationIds.flatMap(operationId => sent.has(operationId) ? [{ operationId, files: sent.get(operationId)! }] : []) } };
    if (operation !== "chats.history" && operation !== "chats.historyChanges") return { ok: false, reason: "not-on-this-placement" };
    const result = operation === "chats.history" ? store.page(hostScope, params as RemoteHistoryParams, () => member)
      : store.changes(hostScope, params as RemoteHistoryChangesParams, () => member);
    if (hold) await hold;
    return result ? { ok: true, result: JSON.parse(JSON.stringify(result)) } : { ok: false, reason: "not-available" };
  });
  const scope = {
    placement: "remote", accountId: "acct_1", owner: "personal", ownerId: "acct_1", projectId: "web", repositoryId: "web", workspaceId: target.workspaceId,
    chatId: target.workspaceId, hostId: HOST, profileId: randomUUID(), deviceId: randomUUID(), grantEpoch: 1, pairingId: "alias", bindingGeneration: 3, accessRevision: "grant-1",
  };
  const refused = async () => ({ ok: false, reason: "not-available" });
  const own = ["messages.window", "messages.search", "chats.titleSeeds", "chats.summariesForFolder"];
  const history = vi.fn(async (_action: unknown) => ({ ok: true, result: null }));
  const commands = {
    open: async () => ({ ok: true, result: { scope: { ...scope } } }), read, resync: refused, history,
    operations: async () => ({ ok: true, result: { operations: [
      ...REMOTE_BASE_OPERATIONS.filter(operation => !["chats.history", "chats.historyChanges"].includes(operation)).map(operation => own.includes(operation)
        ? { operation, revision: 1, state: "unavailable", reason: "not-in-this-version" } : { operation, revision: 1, state: "available" }),
      ...["chats.history", "chats.historyChanges"].map(operation => ({ operation, revision: 1, state: "available" })),
      ...["chats.attach", "chats.detach", "chats.attachment", "chats.attachments"].map(operation => takesFiles ? { operation, revision: 1, state: "available" }
        : { operation, revision: 1, state: "unavailable", reason: "not-on-this-placement" }),
    ] } }),
    list: async () => ({ enabled: true, hosts: [view(change)] }), connect: refused,
    operate: refused, answer: refused, pending: refused, uncertain: refused, checkStatus: refused, retry: refused, dismiss: refused,
  } as unknown as RemoteHostCommands;
  const bridge = new RemoteHostBridge({ commands: gated(commands), active: () => true, now: () => 1_000_000 });
  bridge.apply({ kind: "hosts", enabled: true, hosts: [view(change)] });
  setRemoteRouter(bridge);
  const client = new WorkspaceRuntimeClient({ open: (async () => { throw new Error("cloud"); }) as unknown as () => Promise<CloudPeer>, workspaces: () => [] });
  ends.push(() => { bridge.close(); client.dispose(); });
  const sync = (mode: "resynced" | "replayed" = "resynced") => {
    stream = randomUUID();
    count = 0;
    bridge.apply({ kind: "sync", hostId: HOST, stream, seq: 0, mode, requests: [], snapshot: mode === "replayed" ? null : {
      order, workspaces: [], requests: [], transcripts: [], transcriptsTruncated: false, workspacesTruncated: false,
    } } as never);
  };
  sync();
  const told: string[] = [];
  ends.push(onRemoteRouterChange(message => { if (message?.type === "DB_CHANGED" && (message.kinds as string[]).includes("messages")) told.push(...(message.chatIds as string[] ?? ["all"])); }));
  const write = (id: string, fields: object = {}, chatId = CHAT) => {
    const payload = { id, kind: "text", role: "agent", text: id, createdAt: 100, ...fields };
    upsertChatMessagesBulk(chatId, [{ msgId: id, kind: payload.kind, createdAt: 100, payload: JSON.stringify(payload) }]);
  };
  const decoded = (rows: PersistedMessageWire[]) => rows.map(row => decodeStoredAgentMessage(row, "local"));
  const open = async (chatId = CHAT) => {
    const { messages, turnOpening } = await bridgeMessageWindowSnapshot(client, chatKey(chatId), 200);
    return { messages: decoded(messages), opening: turnOpening && decoded([turnOpening])[0] };
  };
  return {
    CHAT, chatKey, bridge, client, read, history, sync, write, open, told, deliver, interruptions,
    run: (turn?: RunningTurn) => { running = turn; },
    files: sent, failFiles: (fail: boolean) => { filesFail = fail; },
    slowFiles: () => {
      let release!: () => void;
      holdFiles = new Promise(resolve => { release = resolve; });
      return () => { holdFiles = undefined; release(); };
    },
    notices: () => count,
    focus: (ids: string[] | null) => {
      store.focus(ids ? new Set(ids.map(id => target.workspaceId + "/" + id)) : undefined);
      bridge.apply({ kind: "focus", hostId: HOST, stream, chats: ids?.map(chatId => ({ workspaceId: target.workspaceId, chatId })) ?? null });
    },
    show: async (chatId = CHAT) => (await open(chatId)).messages,
    older: async (beforeMsgId: string, limit = 200) => decoded(await bridgeMessageWindowOlder(client, chatKey(), limit, beforeMsgId)),
    asked: () => read.mock.calls.map(([, operation]) => operation).splice(0),
    /** The host tells what changed at most once a second. */
    second: () => vi.advanceTimersByTimeAsync(1_000),
    reconnect: () => { store = connect(); },
    lose: () => { member = false; },
    slow: () => {
      let release!: () => void;
      hold = new Promise(resolve => { release = resolve; });
      return () => { hold = undefined; release(); };
    },
    keepEvents: () => {
      const kept = held = [];
      return () => { held = undefined; for (const event of kept) deliver(event); };
    },
  };
}
const ids = (messages: AgentMessage[]) => messages.map(({ id }) => id);
const texts = (messages: AgentMessage[]) => messages.map(message => (message as { text?: string }).text);

it("keeps that a device opened the turn that runs, and nothing else about it", async () => {
  const host = setup(), sent = randomUUID(), sender = { controllerId: randomUUID(), accountId: randomUUID(), operationId: sent, name: null };
  host.write("p1", { role: "user" });
  host.write(sent, { role: "user" });
  host.write("p3", { role: "user", steeredTurnId: sent });
  host.run({ operation: sent, turnId: "live", sender });
  const messages = await host.show();
  expect(messages.map(message => [message.id, message.turnId, (message as RemotePrompt).fromDevice])).toEqual([["p1", undefined, undefined], [sent, "live", true], ["p3", "live", undefined]]);
  expect(messages.some(message => "sender" in message)).toBe(false);
});

it.each(["restart", "recovered"] as const)("reads a paired Mac interruption %s on a live ending and reconnect", async interruption => {
  const host = setup();
  host.write("p1", { role: "user" });
  host.write("a1", { text: "Saved", turnId: "p1" });
  expect((await host.show())[0]).not.toHaveProperty("turnSummary");
  host.interruptions.set("p1", interruption);
  host.deliver({ kind: "done", workspaceId: target.workspaceId, chatId: host.CHAT, turnId: randomUUID(), stopReason: "interrupted", interruption });
  const expected = { id: "p1", turnSummary: { remoteInterruption: interruption === "restart" ? "restart-saved" : "restart" } };
  expect.soft((await host.show())[0]).toMatchObject(expected);
  host.reconnect();
  host.sync();
  expect((await host.show())[0]).toMatchObject(expected);
});

const FILE: MessageFile = { attachmentId: randomUUID(), name: "plan.png", mimeType: "image/png", size: 5 };
/** As a shared Mac stores what a device sent. */
const saved = (text: string, files = [FILE]) => {
  const { attachments, segments } = withFiles({ id: "", kind: "text" as const, role: "user" as const, text, createdAt: 1 }, files) as AgentTextMessage;
  return { role: "user", text, attachments, segments };
};
const file = (message: AgentMessage | undefined) => (message as AgentTextMessage).attachments?.map(({ name, attachmentId, diskPath }) => ({ name, attachmentId, diskPath }));
const whole = [{ name: "plan.png", attachmentId: FILE.attachmentId, diskPath: `.context/attachments/${FILE.attachmentId}/plan.png` }];
const named = [{ name: "plan.png", attachmentId: undefined, diskPath: undefined }];

it("shows a message's files on a shared Mac so that they open, and asks once for each message", async () => {
  const host = setup({}, true), [first, second, own, plain] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  host.files.set(first, [FILE]);
  host.files.set(second, [FILE]);
  host.write(first, saved("What is this?"));
  // Attached on that Mac itself: its name shows, as before.
  host.write(own, saved("From here"));
  host.write(plain, { role: "user", text: "Only words" });
  // As an older app of that Mac numbered it.
  host.write("user-1", saved("Long ago"));
  const [asked, there] = await host.show();
  expect(file(asked)).toEqual(whole);
  expect((asked as AgentTextMessage).segments).toEqual([{ ...(asked as AgentTextMessage).attachments![0], type: "attachment" }, { type: "text", text: "What is this?" }]);
  expect(file(there)).toEqual(named);
  expect(host.read.mock.calls.filter(([, operation]) => operation === "chats.attachments").map(call => call[3])).toEqual([{ operationIds: [first, own] }]);
  host.write(second, saved(""));
  host.write(first, { ...saved("What is this?"), turnId: "t" });
  await host.second();
  expect((await host.show()).map(message => file(message))).toEqual([whole, named, undefined, named, whole]);
  expect(host.read.mock.calls.filter(([, operation]) => operation === "chats.attachments").map(call => call[3])).toEqual([{ operationIds: [first, own] }, { operationIds: [second] }]);
});

it("shows only the names while a shared Mac doesn't tell of its files, and asks again", async () => {
  const host = setup({}, true), id = randomUUID();
  host.files.set(id, [FILE]);
  host.write(id, saved("Look"));
  host.failFiles(true);
  expect(file((await host.show())[0])).toEqual(named);
  host.failFiles(false);
  expect(file((await host.show())[0])).toEqual(whole);
  expect(file((await host.show())[0])).toEqual(whole);
  expect(host.asked().filter(operation => operation === "chats.attachments")).toHaveLength(2);
  // A later one that nobody answers for takes nothing from those that are known.
  const later = randomUUID();
  host.files.set(later, [FILE]);
  host.failFiles(true);
  host.write(later, saved("And this"));
  await host.second();
  expect((await host.show()).map(message => file(message))).toEqual([whole, named]);
});

it("has the files of older messages too, and of the one its turn began with", async () => {
  const host = setup({}, true), prompt = randomUUID();
  host.files.set(prompt, [FILE]);
  host.write(prompt, saved("Look"));
  for (let n = 0; n < 210; n += 1) host.write(`a${n}`, { turnId: prompt });
  const { opening, messages } = await host.open();
  expect(file(opening)).toEqual(whole);
  expect(file((await host.older(messages[0]!.id))[0])).toEqual(whole);
});

it("has the files of a message that came while it asked for another one's", async () => {
  const host = setup({}, true), [first, second] = [randomUUID(), randomUUID()];
  for (const id of [first, second]) host.files.set(id, [FILE]);
  host.write(first, saved("One"));
  const release = host.slowFiles(), early = host.show();
  await vi.waitFor(() => expect(host.asked()).toContain("chats.attachments"));
  host.write(second, saved("Two"));
  await host.second();
  const late = host.show();
  await vi.waitFor(() => expect(host.asked()).toContain("chats.historyChanges"));
  release();
  await early;
  expect((await late).map(message => file(message))).toEqual([whole, whole]);
});

it("never asks a Mac of an older version for files", async () => {
  const host = setup(), id = randomUUID();
  host.write(id, saved("Look"));
  expect(file((await host.show())[0])).toEqual(named);
  expect(host.asked()).toEqual(["chats.history"]);
});

it("opens what the other computer stored, and follows it by reading only what changed", async () => {
  const host = setup();
  host.write("p1", { role: "user", text: "Fix the build" });
  host.write("a1", { text: "Look", turnId: "p1" });
  expect(await host.show()).toMatchObject([{ id: "p1", role: "user", text: "Fix the build" }, { id: "a1", turnId: "p1", text: "Look" }]);
  await host.show();
  expect(host.asked()).toEqual(["chats.history"]);

  host.write("a1", { text: "Looking", turnId: "p1" });
  host.write("a2", { text: "Done", turnId: "p1" });
  await host.second();
  expect(host.told).toEqual([host.chatKey()]);
  expect(texts(await host.show())).toEqual(["Fix the build", "Looking", "Done"]);
  await host.show();
  expect(host.asked()).toEqual(["chats.history", "chats.historyChanges"]);
});

it.each(["replayed", "resynced"] as const)("keeps an open chat through a dropped connection, and reads it afresh once its computer is back (%s)", async mode => {
  const host = setup();
  const report = (change: Partial<RemoteHostView>) => host.bridge.apply({ kind: "hosts", enabled: true, hosts: [view(change)] });
  const kept = async () => texts(await host.bridge.savedMessages(host.chatKey()) ?? []);
  host.write("p1", { role: "user", text: "Fix the build" });
  host.write("a1", { text: "Look", turnId: "p1" });
  await host.show();
  report({ connected: false, reconnects: true });
  expect(await kept()).toEqual(["Fix the build", "Look"]);
  // The computer went on meanwhile, and a new connection has cursors of its own.
  host.reconnect();
  host.write("a1", { text: "Looking", turnId: "p1" });
  host.write("a2", { text: "Done", turnId: "p1" });
  host.sync(mode);
  report({ connected: true, reconnects: true });
  expect(texts(await host.show())).toEqual(["Fix the build", "Looking", "Done"]);
  // Taken away during the next drop: gone before the connection is back.
  report({ connected: false, reconnects: true });
  expect(await kept()).toHaveLength(3);
  host.bridge.apply({ kind: "access", hostId: HOST, changed: [], removed: [target.workspaceId] });
  expect(await host.bridge.savedMessages(host.chatKey())).toBeNull();
});

it("lets go of a stored chat at once when its computer is left", async () => {
  const host = setup();
  host.write("p1", { role: "user", text: "Fix the build" });
  await host.show();
  host.bridge.apply({ kind: "hosts", enabled: true, hosts: [view({ connected: false })] });
  expect(await host.bridge.savedMessages(host.chatKey())).toBeNull();
});

it("shows every kind of message as this window's own, and says where one can't be shown", async () => {
  const host = setup();
  const odd = "turn/1:\n\"a\"";
  host.write(odd, { role: "user", text: "Look at these", attachments: [
    { name: "shot.png", kind: "image", mimeType: "image/png", diskPath: ".context/attachments/x/shot.png" }, { name: "notes.zzz", kind: "file", mimeType: "x/y" },
  ] });
  host.write("tool", { kind: "tool", toolCallId: "call:1", title: "Edit", toolKind: "edit", status: "completed", turnId: odd, updatedAt: 120, settledAt: 120,
    locations: [{ path: "/Users/dev/notes/src/a.ts", line: 3 }], content: [{ type: "content", content: { type: "text", text: "Saved" } }] });
  host.write("todos", { kind: "tool", toolCallId: "call:2", title: "TodoWrite", status: "completed", updatedAt: 121,
    rawInput: { todos: [{ content: "Ship", status: "pending" }] } });
  host.write("ask", { kind: "tool", toolCallId: "call:3", title: "AskUserQuestion", status: "completed", updatedAt: 122,
    rawOutput: { zerosQuestion: { outcome: "answered", summary: "Yes", answers: [{ prompt: "Go?", value: "Yes" }] } } });
  host.write("think", { kind: "thinking", text: "Hm", durationMs: 5 });
  host.write("notice", { kind: "error_notice", severity: "error", message: "Stopped", recoverable: false });
  host.write("later", { kind: "from-a-later-version" });
  const shown = await host.show();
  expect(shown).toMatchObject([
    { id: odd, attachments: [{ name: "shot.png", kind: "image", mimeType: "image/png" }, { name: "notes.zzz", kind: "file", mimeType: "application/octet-stream" }] },
    { id: "tool", kind: "tool", toolCallId: "call:1", toolKind: "edit", turnId: odd, updatedAt: 120, settledAt: 120,
      locations: [{ path: "src/a.ts", line: 3 }], content: [{ type: "content", content: { type: "text", text: "Saved" } }] },
    { id: "todos", rawInput: { todos: [{ content: "Ship", status: "pending" }] } },
    { id: "ask", rawOutput: { zerosQuestion: { outcome: "answered", summary: "Yes", answers: [{ prompt: "Go?", value: "Yes" }] } } },
    { id: "think", kind: "thinking", durationMs: 5 },
    { id: "notice", kind: "error_notice", message: "Stopped" },
    { id: "later", kind: "text", role: "agent", phase: "commentary", text: "This part can't be shown from the other computer." },
  ]);
  expect(JSON.stringify(shown[0])).not.toContain("diskPath");
});

it("keeps a prompt that can't be shown as the one its turn began with", async () => {
  const host = setup();
  // Its turn's id is longer than the other computer sends.
  host.write("p1", { role: "user", text: "Go", turnId: "t".repeat(1_025) });
  for (let n = 1; n <= 200; n += 1) host.write(`a${n}`, { turnId: "p1" });
  const { messages, opening } = await host.open();
  expect(messages).toHaveLength(200);
  expect(opening).toMatchObject({ id: "p1", kind: "unknown", userTurn: {} });
  expect(isUserTurnMessage(opening)).toBe(true);
});

it("pages back from any message, and keeps the prompt of the turn the window begins inside", async () => {
  const host = setup();
  for (let n = 1; n <= 250; n += 1) host.write(`old${n}`);
  host.write("p1", { role: "user", text: "Go" });
  for (let n = 1; n <= 300; n += 1) host.write(`a${n}`, { turnId: "p1" });
  host.interruptions.set("p1", "recovered");
  const { messages, opening } = await host.open();
  expect(opening).toMatchObject({ turnSummary: { remoteInterruption: "restart" } });
  expect([messages.length, messages[0]!.id, opening]).toMatchObject([200, "a101", { id: "p1", text: "Go" }]);

  expect(ids(await host.older("a101", 1))).toEqual(["a100"]);
  const page = await host.older("a101", 351);
  expect([page.length, page[0]!.id, page.at(-1)!.id]).toEqual([351, "old1", "a100"]);
  expect(await host.older("old1")).toEqual([]);
  await expect(host.older("gone")).rejects.toMatchObject({ reason: "stale-cursor" });

  // A change before the window counts only where it is that prompt.
  host.write("old1", { text: "Changed" });
  host.write("p1", { role: "user", text: "Go on" });
  host.write("a101", { text: "First", turnId: "p1" });
  await host.second();
  const next = await host.open();
  expect([next.messages.length, texts(next.messages)[0], next.opening]).toMatchObject([200, "First", { text: "Go on" }]);
});

it("fills a page the other computer cut short", async () => {
  const host = setup();
  for (let n = 1; n <= 40; n += 1) host.write(`a${n}`, { text: "x".repeat(20_000) });
  host.write("last");
  await host.show();
  expect(ids(await host.older("last", 30))).toEqual(Array.from({ length: 30 }, (_, n) => `a${n + 11}`));
});

it("reads more changes than one answer holds, and a new page where that is less", async () => {
  const host = setup();
  host.write("first");
  await host.show();
  for (let n = 1; n <= 250; n += 1) host.write(`a${n}`);
  await host.second();
  expect(await host.show()).toHaveLength(251);
  expect(host.asked()).toEqual(["chats.history", "chats.historyChanges", "chats.historyChanges"]);
});

it("starts over once messages were taken out there", async () => {
  const host = setup();
  for (const id of ["a", "b", "c"]) host.write(id);
  await host.show();
  truncateChatMessagesFrom(host.CHAT, "b");
  host.write("d");
  await host.second();
  expect(ids(await host.show())).toEqual(["a", "d"]);
  clearChatMessages(host.CHAT);
  await host.second();
  expect(await host.show()).toEqual([]);
  host.write("e");
  await host.second();
  expect(ids(await host.show())).toEqual(["e"]);
});

it("loses nothing that is said while it reads, and asks once for two readers", async () => {
  const host = setup();
  host.write("a");
  const release = host.slow();
  const both = [host.show(), host.show()];
  await vi.waitFor(() => expect(host.read).toHaveBeenCalledTimes(1));
  host.write("b");
  await host.second();
  release();
  expect((await Promise.all(both)).map(ids)).toEqual([["a", "b"], ["a", "b"]]);
  expect(host.asked()).toEqual(["chats.history", "chats.historyChanges"]);

  // The answer can overtake what announces it.
  const tell = host.keepEvents();
  host.write("c");
  await host.second();
  tell();
  expect(ids(await host.show())).toEqual(["a", "b", "c"]);
  await host.show();
  expect(host.asked()).toEqual(["chats.history", "chats.historyChanges", "chats.historyChanges"]);
});

it("opens a new page on every new connection, also after a replay", async () => {
  const host = setup();
  host.write("a");
  await host.show();
  host.reconnect();
  host.write("b");
  host.sync("replayed");
  expect(ids(await host.show())).toEqual(["a", "b"]);
  expect(host.asked()).toEqual(["chats.history", "chats.history"]);
  // The new connection follows it too.
  host.write("c");
  await host.second();
  expect(ids(await host.show())).toEqual(["a", "b", "c"]);
});

it("shows nothing it held once access ended", async () => {
  const host = setup();
  host.write("a");
  await host.show();
  host.lose();
  host.bridge.apply({ kind: "access", hostId: HOST, changed: [], removed: [target.workspaceId] } as never);
  await expect(host.show()).rejects.toMatchObject({ reason: "not-available" });
  host.bridge.apply({ kind: "hosts", enabled: true, hosts: [view({ connected: false })] });
  await expect(host.show()).rejects.toThrow();
});

it("reads again after a refused read, instead of showing what it had", async () => {
  const host = setup();
  host.write("a");
  await host.show();
  host.write("b");
  await host.second();
  host.read.mockResolvedValueOnce({ ok: false, reason: "busy" });
  await expect(host.show()).rejects.toMatchObject({ reason: "busy" });
  expect(ids(await host.show())).toEqual(["a", "b"]);
});

it("refuses a page that answers another request", async () => {
  const host = setup();
  host.write("a");
  host.read.mockResolvedValueOnce({ ok: true, result: { chatId: host.CHAT, rows: [], hasOlder: false } });
  await expect(host.show()).rejects.toMatchObject({ reason: "invalid-response" });
  host.read.mockResolvedValueOnce({ ok: true, result: { chatId: randomUUID(), reset: true } });
  await expect(host.older("a")).rejects.toMatchObject({ reason: "invalid-response" });
});

it("isn't told to read again by the turn's own events, only when it ends", async () => {
  const host = setup();
  host.write("a");
  await host.show();
  const turn = { workspaceId: target.workspaceId, chatId: host.CHAT, turnId: randomUUID() };
  host.deliver({ ...turn, kind: "text", text: "Working" });
  await vi.advanceTimersByTimeAsync(5_000);
  expect(host.told).toEqual([]);
  host.deliver({ ...turn, kind: "done", stopReason: "end_turn" });
  expect(host.told).toEqual([host.chatKey()]);
  expect(host.bridge.content(HOST)?.live[turn.turnId]).toMatchObject({ text: "Working", done: "end_turn" });
});

it("saves these chats to read without a connection too", async () => {
  const host = setup({ savesHistory: true });
  host.write("p/1", { role: "user", text: "Hello" });
  await host.show();
  await vi.waitFor(() => expect(host.history).toHaveBeenCalledWith(expect.objectContaining({ do: "save", chatId: host.CHAT,
    page: expect.objectContaining({ shown: [{ msgId: "p/1", createdAt: 100 }] }) })));
});

it("never asks such a computer for the events it doesn't serve", async () => {
  const host = setup();
  await host.show();
  await host.older("gone").catch(() => {});
  await expect(bridgeMessageSearch(host.client, "word", 10, `remote://${HOST}/${target.workspaceId}`)).rejects.toMatchObject({ reason: "unsupported" });
  expect(host.asked().filter(operation => !operation.startsWith("chats.history"))).toEqual([]);
  expect(remoteRouter()).toBe(host.bridge);
});

it("shows a stopped command from a paired Mac using only the title it already shares", async () => {
  const host = setup();
  host.write("command", { kind: "tool", toolCallId: "call", title: "Running pnpm test", toolKind: "execute", status: "completed", updatedAt: 120,
    rawInput: { command: "pnpm test --private-argument", description: "private description" },
    rawOutput: { _zerosToolCompletion: "stopped", output: "" }, content: [] });
  const shown = await host.show();
  expect(JSON.stringify(shown)).not.toContain("private");
  expect(shown).toMatchObject([{ title: "Running pnpm test", status: "completed", rawInput: { command: "pnpm test" },
    rawOutput: { _zerosToolCompletion: "stopped" }, content: [] }]);
});

it("sends one notice per hidden period and checks the stored cursor once on return even after an early read", async () => {
  const h = setup();
  await h.show();
  for (const label of ["hidden", "locked"]) {
    h.focus([]);
    const before = h.notices();
    h.write("answer", { text: label });
    await h.second();
    expect(texts(await h.show())).toEqual([label]);
    for (let i = 0; i < 4; i++) {
      h.write("answer", { text: label + i });
      await h.second();
    }
    expect(h.notices() - before).toBe(1);
    const reads = h.asked().length;
    h.focus([h.CHAT]);
    const [one, two] = await Promise.all([h.show(), h.show()]);
    expect(texts(one)).toEqual([label + 3]);
    expect(two).toEqual(one);
    expect(h.asked().slice(reads)).toEqual(["chats.historyChanges"]);
  }
  h.focus(null);
  const before = h.notices();
  for (let i = 0; i < 3; i++) { h.write("answer", { text: String(i) }); await h.second(); }
  expect(h.notices() - before).toBe(3);
});
