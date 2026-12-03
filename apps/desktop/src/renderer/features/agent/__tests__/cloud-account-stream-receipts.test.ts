import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudV2Prompt, CloudV2PromptStatus } from "@zeros/protocol/cloud-v2-prompts";
import { emptyPromptJournal, promptOwnerKey, type PromptJournalRecord } from "../cloud-prompt-channel";
import type { AccountStreamNotice, AccountStreamState } from "../../../../../shared/cloud-account-stream";
const f = vi.hoisted(() => ({ doc: undefined as any, listeners: new Set<() => void>(), workspace: { activeChatId: null as string | null, chats: [] as any[] },
  journal: undefined as any, api: undefined as any, historyNotice: undefined as any, retain: undefined as any }));
vi.mock("../cloud-prompt-journal", () => ({ createCloudPromptJournal: () => f.journal }));
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));
vi.mock("../../../platform/cloud-prompt-api", () => ({ cloudPromptApi: () => f.api }));
vi.mock("../../team/control-plane", () => ({ CONTROL_PLANE_URL: "https://api.example.test" }));
vi.mock("../../team/team-store", () => ({ getOrganizationStoreGeneration: () => 1,
  getTeamStoreState: () => ({ me: { user: { id: "account" } } }), subscribeOrganizationSnapshots: (cb: () => void) => { f.listeners.add(cb); return () => f.listeners.delete(cb); } }));
vi.mock("../../team/cloud-workspace-account-access", () => ({ hasCloudWorkspaceAccountAccess: () => true }));
vi.mock("../../../state/cloud-workspace-catalog", () => ({ cloudCatalogGeneration: () => 1, cloudWorkspaceOwnerGeneration: () => 1,
  cloudWorkspaceDocument: () => f.doc, subscribeCloudWorkspaces: (cb: () => void) => { f.listeners.add(cb); return () => f.listeners.delete(cb); } }));
vi.mock("../../../state/workspace-store", () => ({ useWorkspaceStore: { getState: () => f.workspace, subscribe: () => () => {} } }));
// The relay is disconnected throughout: only the account stream can retire a poll.
vi.mock("../../../platform/bridge/active-bridge", () => ({ getActiveBridge: () => ({ statusForWorkspace: () => "disconnected",
  promptReceiptsLiveForWorkspace: () => false, historyNotice: f.historyNotice, retainStreamRevisions: f.retain }) }));
import { CloudPromptRuntime } from "../use-cloud-prompt-outbox";
import { startAccountStream } from "../../../state/cloud-account-stream";
import { BLANK, useSessionsStore } from "../sessions-store";
import { cloudScopedId, cloudWorkspaceKey } from "../../../platform/bridge/cloud-workspace-key";

const target = { organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" };
const chatId = cloudScopedId(target, "chat"), cwd = cloudWorkspaceKey(target), W = target.workspaceId;
const cleanups: Array<() => void> = [];
let rows: CloudV2PromptStatus[], revision: number;
let emitState: (state: AccountStreamState) => void, emitNotice: (notice: AccountStreamNotice) => void;
const listCalls = () => vi.mocked(f.api.list).mock.calls.length;
const proven = (queue = 1): AccountStreamState => ({ open: true, live: true, answered: [W], proven: { [W]: { chat: queue } } });

beforeEach(() => {
  vi.useFakeTimers(); vi.stubGlobal("window", new EventTarget());
  f.listeners.clear(); revision = 0; rows = [];
  f.historyNotice = vi.fn(); f.retain = vi.fn();
  f.doc = { status: "ready", capabilities: { promptOutbox: 1 }, deletedAt: null };
  f.workspace = { activeChatId: chatId, chats: [{ id: chatId, folder: cwd, agentId: "codex" }] };
  useSessionsStore.setState({ sessions: { [chatId]: { ...BLANK, agentId: "codex", cwd, transcriptState: "resident" } }, executionToChatId: {}, pendingLocalTurns: {}, cancellingChats: new Set() });
  const records = new Map<string, PromptJournalRecord>();
  f.journal = { read: async (key: any) => records.get(promptOwnerKey(key)) ?? emptyPromptJournal(key),
    change: async (key: any, update: any) => { const record = update(records.get(promptOwnerKey(key)) ?? emptyPromptJournal(key)); records.set(promptOwnerKey(key), record); return record; },
    owners: async () => [...records.values()].map(record => record.owner), erase: async (key: any) => { records.delete(promptOwnerKey(key)); } };
  f.api = { enqueue: vi.fn(async (payload: CloudV2Prompt) => {
    const receipt = { workspaceId: W, chatId: "chat", userMessageId: payload.userMessageId, epoch: "0", sequence: String(rows.length + 1),
      acceptedAt: new Date(1).toISOString(), workspaceState: "running" as const };
    rows.push({ payload, receipt, state: "queued", cancelRequested: false }); revision++; return receipt;
  }), list: vi.fn(async () => ({ epoch: "0", nextAfter: null, queueRevision: revision, items: rows.map(row => ({ ...row, payload: null })) })),
  stop: vi.fn(async () => ({ chatId: "chat", epoch: "1" })) };
  const handlers = new Map<string, (payload: any) => void>();
  cleanups.push(startAccountStream({ listen: async (event, handler) => { handlers.set(event, handler as never); return () => handlers.delete(event); },
    follow: async () => true, state: async () => ({ open: false, live: false, answered: [], proven: {} }) }, () => []));
  emitState = state => handlers.get("cloud-account-stream")!(state);
  emitNotice = notice => handlers.get("cloud-account-notice")!(notice);
});
afterEach(() => { for (const stop of cleanups.splice(0).reverse()) stop(); vi.useRealTimers(); vi.unstubAllGlobals(); });

async function pending(historyChanged = vi.fn()) {
  const runtime = new CloudPromptRuntime(historyChanged); cleanups.push(runtime.start());
  await vi.advanceTimersByTimeAsync(0);
  await runtime.send(chatId, { text: "one" }, { id: "one" });
  await vi.advanceTimersByTimeAsync(2_500);
  f.api.list.mockClear();
  return runtime;
}

describe("account stream receipts retire a chat's polls only on proof for that chat", () => {
  it("polls every 2 s without proof, every 120 s with it", async () => {
    await pending();
    await vi.advanceTimersByTimeAsync(4_100); expect(listCalls()).toBe(2);
    emitState(proven(revision)); f.api.list.mockClear();
    await vi.advanceTimersByTimeAsync(110_000); expect(listCalls()).toBe(0);
    await vi.advanceTimersByTimeAsync(12_000); expect(listCalls()).toBe(1);
  });

  it.each([
    ["the workspace was answered with chats: null", { open: true, live: true, answered: [W], proven: {} }],
    ["the chat's queue revision is null", { open: true, live: true, answered: [W], proven: { [W]: { other: 1 } } }],
    ["the workspace was refused or removed", { open: true, live: true, answered: [], proven: {} }],
    ["the stream is paused", { open: true, live: false, answered: [W], proven: { [W]: { chat: 1 } } }],
    ["the socket is not open", { open: false, live: false, answered: [], proven: {} }],
  ] as Array<[string, AccountStreamState]>)("returns to today's 2 s poll at once when %s", async (_case, state) => {
    await pending();
    emitState(proven(revision)); f.api.list.mockClear();
    await vi.advanceTimersByTimeAsync(10_000); expect(listCalls()).toBe(0);
    emitState(state);
    await vi.advanceTimersByTimeAsync(2_100); expect(listCalls()).toBeGreaterThanOrEqual(1);
  });

  it("skips the turn_state wake under proof, as for pushed receipts, and wakes without it", async () => {
    const runtime = await pending();
    const turn = { type: "AGENT_SESSION_UPDATE", chatId, executionId: "e", notification: { sessionId: "e", update: { sessionUpdate: "turn_state", turnId: "one", state: "running", startedAt: 1 } } } as any;
    emitState(proven(revision)); f.api.list.mockClear();
    runtime.observe(turn); await vi.advanceTimersByTimeAsync(1_500); expect(listCalls()).toBe(0);
    emitState({ open: false, live: false, answered: [], proven: {} });
    runtime.observe(turn); await vi.advanceTimersByTimeAsync(1_500); expect(listCalls()).toBe(1);
  });

  it("applies a receipt notice with no read, and reads once when a proof names a newer queue revision", async () => {
    await pending();
    emitState(proven(revision)); f.api.list.mockClear();
    emitNotice({ kind: "receipt", ...target, frame: { type: "CLOUD_PROMPT_RECEIPT", chatId: "chat", revision: revision + 1, epoch: "0",
      userMessageId: "one", sequence: "1", state: "accepted", cancelRequested: false } });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(useSessionsStore.getState().sessions[chatId]?.cloudOutbox?.states.one).toBe("accepted");
    expect(listCalls()).toBe(0);
    emitState(proven(revision + 5));
    await vi.advanceTimersByTimeAsync(1_500); expect(listCalls()).toBe(1);
  });

  it("marks a history notice stale through the bridge and rereads only the chat on screen", async () => {
    const historyChanged = vi.fn();
    await pending(historyChanged);
    historyChanged.mockClear();
    emitNotice({ kind: "messages", ...target, chatId: "chat", revision: 7 });
    emitNotice({ kind: "messages", ...target, chatId: "background", revision: 3 });
    expect(f.historyNotice).toHaveBeenCalledWith(target, "chat", 7);
    expect(f.historyNotice).toHaveBeenCalledWith(target, "background", 3);
    expect(historyChanged.mock.calls).toEqual([[chatId]]);
  });

  it.each([
    ["removed or refused", { open: true, live: true, answered: [], proven: {} }],
    ["closed after a 4001", { open: false, live: false, answered: [], proven: {} }],
  ] as Array<[string, AccountStreamState]>)("never deletes this Mac's conversation when the workspace is %s", async (_case, state) => {
    await pending();
    emitState(proven(revision));
    emitState(state);
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await f.journal.owners()).map((owner: { chatId: string }) => owner.chatId)).toEqual(["chat"]);
    expect(Object.keys(useSessionsStore.getState().sessions[chatId]?.cloudOutbox?.states ?? {})).toEqual(["one"]);
  });

  it("keeps revision hints only for workspaces the stream still follows", async () => {
    await pending();
    emitState({ open: true, live: false, answered: [W], proven: {} });
    const keep = f.retain.mock.calls.at(-1)![0] as (value: typeof target) => boolean;
    expect(keep(target)).toBe(false);
    emitState(proven());
    expect((f.retain.mock.calls.at(-1)![0] as (value: typeof target) => boolean)(target)).toBe(true);
  });
});
