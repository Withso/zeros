import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CloudPromptReceiptFrame, CloudV2Prompt, CloudV2PromptStatus } from "@zeros/protocol/cloud-v2-prompts";
import { emptyPromptJournal, promptOwnerKey, type PromptJournalRecord } from "../cloud-prompt-channel";
const f = vi.hoisted(() => ({ apis: new Map<string, any>(), doc: undefined as any, connected: true, push: true, stream: 1,
  listeners: new Set<() => void>(), workspace: { activeChatId: null as string | null, chats: [] as any[] },
  journal: undefined as any, api: undefined as any }));
vi.mock("../cloud-prompt-journal", () => ({ createCloudPromptJournal: () => f.journal }));
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));
vi.mock("../../../platform/cloud-prompt-api", () => ({ cloudPromptApi: (_target: unknown, chat: string) => f.apis.get(chat) ?? f.api }));
vi.mock("../../team/control-plane", () => ({ CONTROL_PLANE_URL: "https://api.example.test" }));
vi.mock("../../team/team-store", () => ({ getOrganizationStoreGeneration: () => 1,
  getTeamStoreState: () => ({ me: { user: { id: "account" } } }), subscribeOrganizationSnapshots: (cb: () => void) => { f.listeners.add(cb); return () => f.listeners.delete(cb); } }));
vi.mock("../../team/cloud-workspace-account-access", () => ({ hasCloudWorkspaceAccountAccess: () => true }));
vi.mock("../../../state/cloud-workspace-catalog", () => ({ cloudCatalogGeneration: () => 1, cloudWorkspaceOwnerGeneration: () => 1,
  cloudWorkspaceDocument: () => f.doc, subscribeCloudWorkspaces: (cb: () => void) => { f.listeners.add(cb); return () => f.listeners.delete(cb); } }));
vi.mock("../../../state/workspace-store", () => ({ useWorkspaceStore: { getState: () => f.workspace, subscribe: () => () => {} } }));
vi.mock("../../../platform/bridge/active-bridge", () => ({ getActiveBridge: () => ({
  statusForWorkspace: () => f.connected ? "connected" : "disconnected", promptReceiptsLiveForWorkspace: () => f.connected && f.push,
  promptReceiptStreamForWorkspace: () => f.connected && f.push ? f.stream : undefined }) }));
import { CloudPromptRuntime } from "../use-cloud-prompt-outbox";
import { cloudPromptTurnActivity, projectCloudPromptSession } from "../cloud-prompt-presentation";
import { groupMessagesIntoTurns } from "../turn-grouping";
import { BLANK, useSessionsStore } from "../sessions-store";
import { cloudScopedId, cloudWorkspaceKey } from "../../../platform/bridge/cloud-workspace-key";

const target = { organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" };
const owner = { ...target, backend: "https://api.example.test", accountId: "account", chatId: "chat" };
const chatId = cloudScopedId(target, "chat"), cwd = cloudWorkspaceKey(target);
let cleanup: (() => void) | undefined, rows: CloudV2PromptStatus[], revision: number, epoch: string;
/** The workspace's state when the control plane accepts a send (its receipt names it). */
let acceptedIn: CloudV2PromptStatus["receipt"]["workspaceState"] = "running";
const listCalls = (api = f.api) => vi.mocked(api.list).mock.calls.length;
const payloadCalls = (api = f.api) => vi.mocked(api.list).mock.calls.filter((call: unknown[]) => call[1]).length;
function apiFor(chat: string, rowsOf: () => CloudV2PromptStatus[], workspaceId = target.workspaceId) {
  return { enqueue: vi.fn(async (payload: CloudV2Prompt) => {
    const receipt = { workspaceId, chatId: chat, userMessageId: payload.userMessageId, epoch, sequence: String(rowsOf().length + 1),
      acceptedAt: new Date(1).toISOString(), workspaceState: acceptedIn };
    rowsOf().push({ payload, receipt, state: "queued", cancelRequested: false }); revision++; return receipt;
  }), list: vi.fn(async (_after: string, payload: boolean) => ({ epoch, nextAfter: null, queueRevision: revision,
    items: rowsOf().map(row => ({ ...row, payload: payload ? row.payload : null })) })), stop: vi.fn(async () => ({ chatId: chat, epoch: "1" })) };
}
const frame = (value: Partial<CloudPromptReceiptFrame> & { revision: number }): CloudPromptReceiptFrame =>
  ({ type: "CLOUD_PROMPT_RECEIPT", chatId: "chat", epoch, ...value }) as CloudPromptReceiptFrame;
const status = (userMessageId: string, state: CloudV2PromptStatus["state"], at: number, cancelRequested = false, sequence = "1") =>
  frame({ revision: at, userMessageId, sequence, state, cancelRequested });
const states = () => useSessionsStore.getState().sessions[chatId]?.cloudOutbox?.states ?? {};
const foreign = (userMessageId: string, state: CloudV2PromptStatus["state"], sequence: string): CloudV2PromptStatus => ({
  receipt: { workspaceId: target.workspaceId, chatId: "chat", userMessageId, epoch, sequence, acceptedAt: new Date(1).toISOString(), workspaceState: "running" },
  state, cancelRequested: false, payload: { chatId: "chat", userMessageId, agentId: "codex", prompt: [{ type: "text", text: "From the other Mac" }], startedAt: 2 } });

beforeEach(() => {
  vi.useFakeTimers(); vi.stubGlobal("window", new EventTarget());
  f.apis.clear(); f.listeners.clear(); f.connected = true; f.push = true; f.stream = 1; revision = 0; epoch = "0"; rows = []; acceptedIn = "running";
  f.doc = { status: "ready", capabilities: { promptOutbox: 1 }, deletedAt: null };
  f.workspace = { activeChatId: chatId, chats: [{ id: chatId, folder: cwd, agentId: "codex" }] };
  useSessionsStore.setState({ sessions: { [chatId]: { ...BLANK, agentId: "codex", cwd, transcriptState: "resident" } }, executionToChatId: {}, pendingLocalTurns: {}, cancellingChats: new Set() });
  const records = new Map<string, PromptJournalRecord>();
  f.journal = { read: async (key: any) => records.get(promptOwnerKey(key)) ?? emptyPromptJournal(key),
    change: async (key: any, update: any) => { const record = update(records.get(promptOwnerKey(key)) ?? emptyPromptJournal(key)); records.set(promptOwnerKey(key), record); return record; },
    owners: async () => [...records.values()].map(record => record.owner), erase: async (key: any) => { records.delete(promptOwnerKey(key)); } };
  f.api = apiFor("chat", () => rows);
});
afterEach(() => { cleanup?.(); cleanup = undefined; vi.useRealTimers(); vi.unstubAllGlobals(); });

async function sent(ids: string[] = ["one"]) {
  const runtime = new CloudPromptRuntime(); cleanup = runtime.start();
  await vi.advanceTimersByTimeAsync(0);
  for (const id of ids) await runtime.send(chatId, { text: id }, { id });
  // The relay announces each insert, as it would for this Mac's own sends.
  ids.forEach((id, index) => push(runtime, status(id, "queued", index + 1, false, String(index + 1))));
  await vi.advanceTimersByTimeAsync(1_500);
  f.api.list.mockClear();
  return runtime;
}
const turn = (turnId: string, state = "running") => ({ type: "AGENT_SESSION_UPDATE", chatId, executionId: "execution",
  notification: { sessionId: "execution", update: { sessionUpdate: "turn_state", turnId, state, startedAt: 1 } } }) as any;
const push = (runtime: CloudPromptRuntime, value: CloudPromptReceiptFrame | { type: "CLOUD_PROMPT_RECEIPTS"; state: "live" | "resync" | "paused" }) =>
  runtime.promptReceipts({ ...target, frame: value });

it("reads nothing for worker turn events or a send's commit while receipts are pushed", async () => {
  const runtime = await sent();
  for (let i = 0; i < 50; i++) runtime.observe(i % 2 ? turn("one") : { ...turn("one"), notification: { sessionId: "execution", update: { sessionUpdate: "user_message_recorded" } } });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(listCalls()).toBe(0);
  await runtime.send(chatId, { text: "two" }, { id: "two" }); await vi.advanceTimersByTimeAsync(10_000);
  expect(f.api.enqueue).toHaveBeenCalledTimes(2); expect(listCalls()).toBe(0);
});

it("reads nothing when a chat comes back into view while this stream already proves its receipts", async () => {
  const runtime = await sent();
  runtime.refresh(chatId); await vi.advanceTimersByTimeAsync(5_000);
  expect(listCalls()).toBe(0);
  // A new stream proves nothing yet: the chat reads once, then is proven on it.
  f.stream = 2; runtime.refresh(chatId); await vi.advanceTimersByTimeAsync(5_000);
  expect(listCalls()).toBe(1);
  runtime.refresh(chatId); await vi.advanceTimersByTimeAsync(5_000);
  expect(listCalls()).toBe(1);
  // Without push, focus reads as before.
  f.push = false; runtime.refresh(chatId); await vi.advanceTimersByTimeAsync(5_000);
  expect(listCalls()).toBe(2);
});

it("keeps today's event-woken reads when the relay does not push receipts", async () => {
  f.push = false;
  const runtime = await sent();
  runtime.observe(turn("one")); await vi.advanceTimersByTimeAsync(0);
  expect(listCalls()).toBe(1);
});

it("applies a pushed status and moves only forward", async () => {
  const runtime = await sent(), at = revision;
  push(runtime, status("one", "accepted", at + 1)); await vi.advanceTimersByTimeAsync(0);
  expect(states().one).toBe("accepted");
  push(runtime, status("one", "inboxed", at + 2)); await vi.advanceTimersByTimeAsync(0);
  expect(states().one).toBe("accepted");
  push(runtime, status("one", "completed", at + 3)); await vi.advanceTimersByTimeAsync(0);
  push(runtime, status("one", "failed", at + 4)); await vi.advanceTimersByTimeAsync(0);
  expect(states().one).toBe("completed");
  expect(listCalls()).toBe(0);
});

it("ignores a frame at or below the last read's revision, and one from an older epoch", async () => {
  const runtime = await sent(), at = revision;
  // The last read: a new stream proves nothing yet, so the chat in view reads once.
  f.stream = 2; runtime.refresh(chatId); await vi.advanceTimersByTimeAsync(5_000); f.api.list.mockClear();
  push(runtime, status("one", "completed", at)); await vi.advanceTimersByTimeAsync(0);
  expect(states().one).toBe("queued");
  epoch = "1"; push(runtime, frame({ revision: at + 1 })); await vi.advanceTimersByTimeAsync(0);
  push(runtime, { ...status("one", "completed", at + 2), epoch: "0" }); await vi.advanceTimersByTimeAsync(0);
  expect(states().one).toBe("queued"); expect(listCalls()).toBe(0);
});

it("applies every receipt a Stop changed under one revision, with one payload-free read for its cause", async () => {
  const runtime = await sent(["a", "b", "c"]), at = revision;
  push(runtime, status("a", "accepted", at + 1, false, "1")); await vi.advanceTimersByTimeAsync(0);
  epoch = "1";
  push(runtime, frame({ revision: at + 2 }));
  push(runtime, status("a", "accepted", at + 2, true, "1"));
  push(runtime, status("b", "cancelled", at + 2, true, "2"));
  push(runtime, status("c", "cancelled", at + 2, true, "3"));
  await vi.advanceTimersByTimeAsync(0);
  expect(states()).toMatchObject({ a: "accepted", b: "cancelled", c: "cancelled" });
  const record = await f.journal.read(owner);
  expect(record.epoch).toBe("1");
  expect(record.entries.find((entry: any) => entry.payload.userMessageId === "a")?.cancelRequested).toBe(true);
  // A frame names no cause, so the two cancellations share one read for it, without payloads.
  expect(listCalls()).toBe(1); expect(payloadCalls()).toBe(0);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(listCalls()).toBe(1);
});

const presentations = () => useSessionsStore.getState().sessions[chatId]?.cloudOutbox?.presentations ?? {};
const silentStop = (row: CloudV2PromptStatus) => Object.assign(row, { state: "cancelled", cancelRequested: false, cancelCause: "worker_silent" });

it("labels an automatic stop from its pushed cancellation, with no read asked for", async () => {
  const runtime = await sent(), at = revision;
  silentStop(rows[0]); revision++;
  push(runtime, status("one", "cancelled", at + 1)); await vi.advanceTimersByTimeAsync(0);
  expect(presentations().one).toMatchObject({ status: "cancelled", stopCause: "worker_silent" });
  expect(listCalls()).toBe(1); expect(payloadCalls()).toBe(0);
  // Learned once: time and the chat coming back into view read nothing more.
  await vi.advanceTimersByTimeAsync(60_000); runtime.refresh(chatId); await vi.advanceTimersByTimeAsync(5_000);
  expect(listCalls()).toBe(1);
});

it("keeps a pushed cancellation's cause read owed through failures while the workspace is stopped", async () => {
  const runtime = await sent(), at = revision;
  f.doc = { ...f.doc, status: "stopped" }; f.listeners.forEach(listener => listener());
  silentStop(rows[0]); revision++;
  f.api.list.mockRejectedValueOnce(new Error("offline")).mockRejectedValueOnce(new Error("offline"));
  push(runtime, status("one", "cancelled", at + 1)); await vi.advanceTimersByTimeAsync(0);
  expect(listCalls()).toBe(1);
  expect(presentations().one).toMatchObject({ status: "cancelled" }); expect(presentations().one?.stopCause).toBeUndefined();
  await vi.advanceTimersByTimeAsync(2_500); expect(listCalls()).toBe(2);
  // Retries back off, bounded, and stop once a read succeeds.
  await vi.advanceTimersByTimeAsync(3_000); expect(listCalls()).toBe(2);
  await vi.advanceTimersByTimeAsync(1_000); expect(listCalls()).toBe(3);
  expect(presentations().one).toMatchObject({ status: "cancelled", stopCause: "worker_silent" });
  await vi.advanceTimersByTimeAsync(120_000); expect(listCalls()).toBe(3);
});

const waitingSince = () => {
  const projected = projectCloudPromptSession(useSessionsStore.getState().sessions[chatId]!), turns = groupMessagesIntoTurns(projected.messages);
  return cloudPromptTurnActivity(projected, turns, turns.length - 1).waitingSince;
};
it("stops waiting on the cloud computer once the worker reports the message running, before its receipt says so", async () => {
  const runtime = await sent(), at = revision;
  expect(waitingSince()).toEqual(expect.any(Number));
  runtime.observe(turn("one")); await vi.advanceTimersByTimeAsync(0);
  expect(states().one).toBe("queued"); expect(waitingSince()).toBeUndefined();
  push(runtime, status("one", "inboxed", at + 1)); await vi.advanceTimersByTimeAsync(0);
  expect(states().one).toBe("inboxed"); expect(waitingSince()).toBeUndefined();
});
it("never waits on the cloud computer for a message the worker reported running before its first receipt", async () => {
  const runtime = new CloudPromptRuntime(); cleanup = runtime.start();
  await vi.advanceTimersByTimeAsync(0);
  await runtime.send(chatId, { text: "one" }, { id: "one" });
  runtime.observe(turn("one")); await vi.advanceTimersByTimeAsync(0);
  push(runtime, status("one", "queued", 1)); await vi.advanceTimersByTimeAsync(1_500);
  expect(states().one).toBe("queued"); expect(waitingSince()).toBeUndefined();
});

it("suspends a failing cause read while its conversation is closed, and resumes it when reopened", async () => {
  const runtime = await sent(), at = revision;
  silentStop(rows[0]); revision++;
  f.api.list.mockRejectedValue(new Error("offline"));
  push(runtime, status("one", "cancelled", at + 1)); await vi.advanceTimersByTimeAsync(0);
  expect(listCalls()).toBe(1);
  useSessionsStore.getState().detachSession(chatId);
  await vi.advanceTimersByTimeAsync(600_000);
  expect(listCalls()).toBe(1);
  // Reopened: the cause read is owed again, and succeeds.
  f.api.list.mockImplementation(apiFor("chat", () => rows).list);
  useSessionsStore.setState(state => ({ sessions: { ...state.sessions, [chatId]: { ...BLANK, agentId: "codex", cwd, transcriptState: "resident" } } }));
  runtime.refresh(chatId); await vi.advanceTimersByTimeAsync(5_000);
  expect(listCalls()).toBeGreaterThanOrEqual(2);
  expect(presentations().one).toMatchObject({ status: "cancelled", stopCause: "worker_silent" });
});

it("fetches another device's payload from the cursor, and a cause without payloads", async () => {
  const runtime = await sent(["a"]);
  // A read on a new stream moves the cursor past "a".
  f.stream = 2; runtime.refresh(chatId); await vi.advanceTimersByTimeAsync(5_000); f.api.list.mockClear();
  // This server answers only rows after `after`, as the control plane does.
  f.api.list.mockImplementation(async (after: string, payload: boolean) => ({ epoch, nextAfter: null, queueRevision: revision,
    items: rows.filter(row => BigInt(row.receipt.sequence) > BigInt(after)).map(row => ({ ...row, payload: payload ? row.payload : null })) }));
  const at = revision;
  silentStop(rows[0]); rows.push(foreign("x", "queued", "2")); revision += 2;
  push(runtime, status("a", "cancelled", at + 1, false, "1"));
  push(runtime, status("x", "queued", at + 2, false, "2"));
  await vi.advanceTimersByTimeAsync(5_000);
  const calls = vi.mocked(f.api.list).mock.calls as [string, boolean][];
  expect(calls.filter(([after, payload]) => payload && after === "0")).toEqual([]);
  expect(calls).toContainEqual(["0", false]);
  expect(states().x).toBe("queued");
  expect(presentations().a).toMatchObject({ status: "cancelled", stopCause: "worker_silent" });
});

it("asks no cause for a cancellation this Mac's own Stop made", async () => {
  const runtime = await sent(), at = revision;
  // The control plane says this Stop moved the conversation's epoch: it, not another stop, cancelled the turn.
  vi.mocked(f.api.stop).mockResolvedValueOnce({ chatId: "chat", epoch: "1", applied: true });
  await runtime.stop(chatId); await vi.advanceTimersByTimeAsync(0); f.api.list.mockClear();
  epoch = "1"; push(runtime, frame({ revision: at + 1 })); push(runtime, status("one", "cancelled", at + 1, true));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(states().one).toBe("cancelled"); expect(listCalls()).toBe(0);
});

it.each([["found it already stopped", { applied: false }], ["could not say (an older control plane)", {}]] as const)(
  "reads one cause, without payloads, for a turn this Mac's Stop %s", async (_, reply) => {
  const runtime = await sent(), at = revision;
  // The Mac prepares its Stop at epoch 0 (its fence read); the silent-worker stop wins, records its cause and moves the
  // conversation to epoch 1; the Mac's Stop then finds epoch 1 and returns it.
  vi.mocked(f.api.stop).mockImplementationOnce(async () => {
    silentStop(rows[0]); rows[0].cancelRequested = true; epoch = "1"; revision++;
    return { chatId: "chat", epoch: "1", ...reply };
  });
  await runtime.stop(chatId); await vi.advanceTimersByTimeAsync(0);
  push(runtime, frame({ revision: at + 1 })); push(runtime, status("one", "cancelled", at + 1, true));
  await vi.advanceTimersByTimeAsync(60_000);
  // The Stop's fence read, then one payload-free read for the cause.
  expect(f.api.list.mock.calls).toEqual([["0", false], [expect.any(String), false]]);
  expect(states().one).toBe("cancelled");
  expect(presentations().one).toMatchObject({ status: "cancelled", stopCause: "worker_silent" });
});

it("reads the cause when the silent-worker stop won before this Mac's Stop even read the epoch it stops through", async () => {
  const runtime = await sent();
  // The turn was sent at epoch 0. The sweep cancels it and moves to epoch 1; the Mac's Stop then reads epoch 1 and
  // applies through it (to 2): it applied, but not to this turn.
  silentStop(rows[0]); rows[0].cancelRequested = true; epoch = "1"; revision++;
  vi.mocked(f.api.stop).mockImplementationOnce(async () => { epoch = "2"; revision++; return { chatId: "chat", epoch: "2", applied: true }; });
  await runtime.stop(chatId); await vi.advanceTimersByTimeAsync(60_000);
  expect(f.api.list.mock.calls).toEqual([["0", false], [expect.any(String), false]]);
  expect(presentations().one).toMatchObject({ status: "cancelled", stopCause: "worker_silent" });
});

it("leaves no cause read owed once this Mac's Stop proves it cancelled the turn, though its cancellation was pushed first", async () => {
  const runtime = await sent(), at = revision;
  let release!: () => void;
  vi.mocked(f.api.stop).mockImplementationOnce(() => new Promise(resolve => { release = () => {
    epoch = "1"; Object.assign(rows[0], { state: "cancelled", cancelRequested: true, cancelCause: "user" }); revision++;
    resolve({ chatId: "chat", epoch: "1", applied: true });
  }; }));
  const stopping = runtime.stop(chatId); await vi.advanceTimersByTimeAsync(0);
  expect(f.api.list.mock.calls).toEqual([["0", false]]);
  // The cancellation is pushed before the Stop's reply arrives, and this Mac goes offline.
  f.api.list.mockRejectedValue(new TypeError("Failed to fetch"));
  epoch = "1"; push(runtime, frame({ revision: at + 1 })); push(runtime, status("one", "cancelled", at + 1, true));
  await vi.advanceTimersByTimeAsync(0);
  release(); await stopping; await vi.advanceTimersByTimeAsync(0);
  const reads = listCalls();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(listCalls()).toBe(reads);
});

// A failed start cancels what was sent while the workspace started, without moving the conversation's epoch: a later
// Stop still applies (moves it) and matches the turn's epoch, but did not cancel it.
const failedStart = (row: CloudV2PromptStatus) => Object.assign(row, { state: "cancelled", cancelRequested: true, startFailed: true });
it("keeps the failed start a Stop's fence read returned, and reads its cause instead of taking the turn as stopped", async () => {
  const runtime = await sent();
  failedStart(rows[0]); revision++;
  vi.mocked(f.api.stop).mockImplementationOnce(async () => { epoch = "1"; revision++; return { chatId: "chat", epoch: "1", applied: true }; });
  await runtime.stop(chatId); await vi.advanceTimersByTimeAsync(60_000);
  expect(f.api.list.mock.calls).toEqual([["0", false], [expect.any(String), false]]);
  expect(presentations().one).toMatchObject({ status: "failed" });
});
it("reads the cause of a turn sent while the workspace started, should it fail to start between a Stop's read and its request", async () => {
  acceptedIn = "starting";
  const runtime = await sent();
  vi.mocked(f.api.stop).mockImplementationOnce(async () => {
    failedStart(rows[0]); epoch = "1"; revision += 2; return { chatId: "chat", epoch: "1", applied: true };
  });
  await runtime.stop(chatId); await vi.advanceTimersByTimeAsync(60_000);
  expect(f.api.list.mock.calls).toEqual([["0", false], [expect.any(String), false]]);
  expect(presentations().one).toMatchObject({ status: "failed" });
});

it("reads exactly once for a revision gap", async () => {
  const runtime = await sent(), at = revision;
  push(runtime, status("one", "accepted", at + 3)); push(runtime, status("one", "accepted", at + 5));
  await vi.advanceTimersByTimeAsync(5_000);
  expect(listCalls()).toBe(1); expect(payloadCalls()).toBe(0);
  expect(states().one).toBe("accepted");
});

it.each(["queued", "failed"] as const)("reads once with payloads for another device's %s message, and never for a completed one", async state => {
  const runtime = await sent(), at = revision;
  push(runtime, status("other-done", "completed", at + 1, false, "2")); await vi.advanceTimersByTimeAsync(5_000);
  expect(listCalls()).toBe(0);
  rows.push(foreign("other", state, "3")); revision += 1;
  push(runtime, status("other", state, at + 2, false, "3")); push(runtime, status("other", state, at + 2, false, "3"));
  await vi.advanceTimersByTimeAsync(5_000);
  expect(listCalls()).toBe(1); expect(payloadCalls()).toBe(1);
  expect(states().other).toBe(state);
});

it("ignores frames for a conversation this Mac has no channel for", async () => {
  const runtime = await sent(), other = apiFor("elsewhere", () => []);
  f.apis.set("elsewhere", other);
  push(runtime, { ...status("x", "queued", 99), chatId: "elsewhere" }); await vi.advanceTimersByTimeAsync(5_000);
  expect(other.list).not.toHaveBeenCalled(); expect(listCalls()).toBe(0);
});

it("reads each pending conversation of the workspace once on resync", async () => {
  const runtime = await sent();
  const otherChat = cloudScopedId(target, "second"), otherRows: CloudV2PromptStatus[] = [], second = apiFor("second", () => otherRows);
  f.apis.set("second", second);
  f.workspace.chats.push({ id: otherChat, folder: cwd, agentId: "codex" });
  useSessionsStore.setState({ sessions: { ...useSessionsStore.getState().sessions, [otherChat]: { ...BLANK, agentId: "codex", cwd, transcriptState: "resident" } } });
  await runtime.send(otherChat, { text: "x" }, { id: "x" }); await vi.advanceTimersByTimeAsync(1_500);
  f.api.list.mockClear(); second.list.mockClear();
  runtime.promptReceipts({ organizationId: target.organizationId, workspaceId: "33333333-3333-4333-8333-333333333333", frame: { type: "CLOUD_PROMPT_RECEIPTS", state: "resync" } });
  await vi.advanceTimersByTimeAsync(5_000);
  expect(listCalls() + listCalls(second)).toBe(0);
  push(runtime, { type: "CLOUD_PROMPT_RECEIPTS", state: "resync" }); await vi.advanceTimersByTimeAsync(5_000);
  expect(listCalls()).toBe(1); expect(listCalls(second)).toBe(1);
});

it("retries an owed repair with growing delays until it succeeds, even with no pending receipt", async () => {
  const runtime = await sent(), at = revision;
  push(runtime, status("one", "completed", at + 1)); await vi.advanceTimersByTimeAsync(0);
  expect(states().one).toBe("completed");
  f.api.list.mockRejectedValueOnce(new TypeError("Failed to fetch")).mockRejectedValueOnce(new TypeError("Failed to fetch"));
  push(runtime, frame({ revision: at + 5 }));
  await vi.advanceTimersByTimeAsync(0); expect(listCalls()).toBe(1);
  await vi.advanceTimersByTimeAsync(2_100); expect(listCalls()).toBe(2);
  await vi.advanceTimersByTimeAsync(2_100); expect(listCalls()).toBe(2);
  await vi.advanceTimersByTimeAsync(2_100); expect(listCalls()).toBe(3);
  await vi.advanceTimersByTimeAsync(120_000); expect(listCalls()).toBe(3);
});

it("runs one more read when a repair is owed while a read is in flight", async () => {
  const runtime = await sent(), at = revision;
  let release!: () => void; const gate = { promise: new Promise<void>(resolve => { release = resolve; }) };
  const list = f.api.list.getMockImplementation()!;
  f.api.list.mockImplementationOnce(async (...args: [string, boolean]) => { await gate.promise; return list(...args); });
  push(runtime, frame({ revision: at + 3 })); await vi.advanceTimersByTimeAsync(0);
  expect(listCalls()).toBe(1);
  push(runtime, frame({ revision: at + 6 })); push(runtime, frame({ revision: at + 9 })); await vi.advanceTimersByTimeAsync(0);
  expect(listCalls()).toBe(1);
  release(); await vi.advanceTimersByTimeAsync(5_000);
  expect(listCalls()).toBe(2);
});

it("replaces the 15 s poll with a 120 s safety read while a receipt is pending, and returns to it without push", async () => {
  await sent();
  // A new stream: the queue is not yet proven on it.
  f.stream = 2;
  await vi.advanceTimersByTimeAsync(118_000); expect(listCalls()).toBe(0);
  await vi.advanceTimersByTimeAsync(4_000); expect(listCalls()).toBe(1);
  f.push = false; await vi.advanceTimersByTimeAsync(16_000); expect(listCalls()).toBe(2);
});

it("waits 10 min between safety reads once a read proved the queue on the current stream, and 120 s again on a new one", async () => {
  await sent();
  await vi.advanceTimersByTimeAsync(590_000); expect(listCalls()).toBe(0);
  await vi.advanceTimersByTimeAsync(12_000); expect(listCalls()).toBe(1);
  f.stream = 2;
  await vi.advanceTimersByTimeAsync(122_000); expect(listCalls()).toBe(2);
  await vi.advanceTimersByTimeAsync(122_000); expect(listCalls()).toBe(2);
});

it("does not take a read started before a reconnect as the new stream's repair or proof", async () => {
  const runtime = await sent();
  let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
  const list = f.api.list.getMockImplementation()!;
  // A Retry's read answers with what it saw before the reconnect.
  f.api.list.mockImplementationOnce(async (...args: [string, boolean]) => { const value = await list(...args); await gate; return value; });
  const recovered = runtime.recover(chatId, "one"); await vi.advanceTimersByTimeAsync(0);
  expect(listCalls()).toBe(1);
  // The turn completes while the connection is down, before the new stream subscribes.
  rows[0] = { ...rows[0]!, state: "completed" }; revision += 1;
  f.stream = 2; runtime.observe({ type: "ENGINE_READY" } as any); await vi.advanceTimersByTimeAsync(0);
  release(); await recovered; await vi.advanceTimersByTimeAsync(5_000);
  expect(listCalls()).toBe(2); expect(states().one).toBe("completed");
});

it("reads a proven chat with an unsettled turn when it comes into view, at most every 30 s; a settled chat stays free", async () => {
  const runtime = await sent();
  await vi.advanceTimersByTimeAsync(30_000);
  runtime.refresh(chatId); await vi.advanceTimersByTimeAsync(2_000);
  expect(listCalls()).toBe(1);
  runtime.refresh(chatId); await vi.advanceTimersByTimeAsync(20_000);
  expect(listCalls()).toBe(1);
  await vi.advanceTimersByTimeAsync(10_000);
  runtime.refresh(chatId); await vi.advanceTimersByTimeAsync(2_000);
  expect(listCalls()).toBe(2);
  push(runtime, status("one", "completed", revision + 1)); revision += 1; await vi.advanceTimersByTimeAsync(31_000);
  runtime.refresh(chatId); await vi.advanceTimersByTimeAsync(2_000);
  expect(listCalls()).toBe(2); expect(states().one).toBe("completed");
});

it("retries an undelivered Send every 2 s under push", async () => {
  const runtime = new CloudPromptRuntime(); cleanup = runtime.start(); await vi.advanceTimersByTimeAsync(0);
  f.api.enqueue.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  await runtime.send(chatId, { text: "retry" }, { id: "retry" }).catch(() => {});
  expect(f.api.enqueue).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(2_100);
  expect(f.api.enqueue).toHaveBeenCalledTimes(2);
});

it("owes a read when a pushed frame cannot be applied", async () => {
  const runtime = await sent(), at = revision;
  f.journal.change = vi.fn(f.journal.change).mockRejectedValueOnce(new Error("storage unavailable"));
  push(runtime, status("one", "accepted", at + 1));
  await vi.advanceTimersByTimeAsync(5_000);
  expect(listCalls()).toBe(1); expect(states().one).toBe("queued");
});

it("reads the conversation on screen on resync even with no pending receipt, retrying a failed read", async () => {
  const runtime = await sent(), at = revision;
  push(runtime, status("one", "completed", at + 1)); await vi.advanceTimersByTimeAsync(5_000);
  expect(states().one).toBe("completed"); expect(listCalls()).toBe(0);
  f.api.list.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  push(runtime, { type: "CLOUD_PROMPT_RECEIPTS", state: "resync" });
  await vi.advanceTimersByTimeAsync(0); expect(listCalls()).toBe(1);
  await vi.advanceTimersByTimeAsync(2_100); expect(listCalls()).toBe(2);
  await vi.advanceTimersByTimeAsync(120_000); expect(listCalls()).toBe(2);
});

it("does not read another workspace's conversation on screen for a resync", async () => {
  const runtime = await sent(), at = revision;
  push(runtime, status("one", "completed", at + 1)); await vi.advanceTimersByTimeAsync(5_000);
  runtime.promptReceipts({ organizationId: target.organizationId, workspaceId: "33333333-3333-4333-8333-333333333333", frame: { type: "CLOUD_PROMPT_RECEIPTS", state: "resync" } });
  await vi.advanceTimersByTimeAsync(5_000);
  expect(listCalls()).toBe(0);
});

it("owes the reconnect read for the conversation on screen under push, retrying it until it succeeds", async () => {
  const runtime = await sent(), at = revision;
  push(runtime, status("one", "completed", at + 1)); await vi.advanceTimersByTimeAsync(5_000);
  rows.push(foreign("other", "queued", "2")); revision += 1;
  f.api.list.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  runtime.observe({ type: "ENGINE_READY" } as any); await vi.advanceTimersByTimeAsync(0);
  expect(listCalls()).toBe(1);
  runtime.observe(turn("other")); await vi.advanceTimersByTimeAsync(0);
  expect(listCalls()).toBe(1);
  await vi.advanceTimersByTimeAsync(2_100);
  expect(listCalls()).toBeGreaterThanOrEqual(2); expect(states().other).toBe("queued");
  // The other Mac's queued prompt is now pending here, and the read proved its queue: only the 10 min safety read follows.
  const reads = listCalls(); await vi.advanceTimersByTimeAsync(122_000);
  expect(listCalls()).toBe(reads);
  await vi.advanceTimersByTimeAsync(480_000);
  expect(listCalls()).toBe(reads + 1);
});

it("keeps today's single reconnect read without push", async () => {
  f.push = false;
  const runtime = await sent(), at = revision;
  push(runtime, status("one", "completed", at + 1)); await vi.advanceTimersByTimeAsync(5_000);
  f.api.list.mockClear();
  f.api.list.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  runtime.observe({ type: "ENGINE_READY" } as any); await vi.advanceTimersByTimeAsync(0);
  expect(listCalls()).toBe(1);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(listCalls()).toBe(1);
});

it("proves a queue revision current only while receipts are pushed and no read is owed", async () => {
  const { provenCloudPromptQueueRevision } = await import("../../../platform/cloud-prompt-queue-proof");
  const runtime = await sent(), at = revision, chat = { ...target, chatId: "chat" };
  expect(provenCloudPromptQueueRevision(chat)).toBe(at);
  push(runtime, status("one", "accepted", at + 1)); await vi.advanceTimersByTimeAsync(0);
  expect(provenCloudPromptQueueRevision(chat)).toBe(at + 1);
  expect(provenCloudPromptQueueRevision({ ...chat, chatId: "elsewhere" })).toBeUndefined();
  f.push = false; expect(provenCloudPromptQueueRevision(chat)).toBeUndefined(); f.push = true;
  f.api.list.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  push(runtime, frame({ revision: at + 5 })); await vi.advanceTimersByTimeAsync(0);
  expect(provenCloudPromptQueueRevision(chat)).toBeUndefined();
  await vi.advanceTimersByTimeAsync(2_100);
  expect(provenCloudPromptQueueRevision(chat)).toBe(at + 5);
  cleanup?.(); cleanup = undefined;
  expect(provenCloudPromptQueueRevision(chat)).toBeUndefined();
});

it("drops every proof on a stream gap and proves again only after a read on the new stream", async () => {
  const { provenCloudPromptQueueRevision } = await import("../../../platform/cloud-prompt-queue-proof");
  const runtime = await sent(), chat = { ...target, chatId: "chat" };
  push(runtime, status("one", "completed", revision + 1)); revision += 1; await vi.advanceTimersByTimeAsync(5_000);
  expect(provenCloudPromptQueueRevision(chat)).toBe(revision);
  // Off screen, nothing pending: the connection drops and another Mac queues a prompt meanwhile.
  f.workspace.activeChatId = null;
  f.connected = false; expect(provenCloudPromptQueueRevision(chat)).toBeUndefined();
  rows.push(foreign("other", "queued", "2")); revision += 1;
  f.connected = true; f.stream = 2;
  push(runtime, { type: "CLOUD_PROMPT_RECEIPTS", state: "live" });
  runtime.observe({ type: "ENGINE_READY" } as any); await vi.advanceTimersByTimeAsync(5_000);
  expect(provenCloudPromptQueueRevision(chat)).toBeUndefined();
  // A complete read made on the new stream proves it again.
  runtime.refresh(chatId); await vi.advanceTimersByTimeAsync(5_000);
  expect(provenCloudPromptQueueRevision(chat)).toBe(revision);
  f.stream = 3; expect(provenCloudPromptQueueRevision(chat)).toBeUndefined();
});
