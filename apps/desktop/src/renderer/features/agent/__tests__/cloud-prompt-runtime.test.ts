import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudV2Prompt, CloudV2PromptStatus } from "@zeros/protocol/cloud-v2-prompts";
import { emptyPromptJournal, promptOwnerKey, type CloudPromptJournal, type PromptJournalRecord } from "../cloud-prompt-channel";
const f = vi.hoisted(() => ({ generation: 1, ownerGeneration: 1, apis: new Map<string, any>(), doc: undefined as any, accountId: "account", allowed: true,
  toastError: vi.fn(),
  listeners: new Set<() => void>(), docs: new Map<string, any>(), workspace: { activeChatId: null as string | null, chats: [] as any[] },
  journal: undefined as unknown as CloudPromptJournal, api: undefined as any }));
vi.mock("../cloud-prompt-journal", () => ({ createCloudPromptJournal: () => f.journal }));
vi.mock("sonner", () => ({ toast: { error: f.toastError } }));
vi.mock("../../../platform/cloud-prompt-api", () => ({ cloudPromptApi: (_target: unknown, chat: string) => f.apis.get(chat) ?? f.api }));
vi.mock("../../team/control-plane", () => ({ CONTROL_PLANE_URL: "https://api.example.test" }));
vi.mock("../../team/team-store", () => ({ getOrganizationStoreGeneration: () => f.generation,
  getTeamStoreState: () => ({ me: { user: { id: f.accountId } } }), subscribeOrganizationSnapshots: (cb: () => void) => { f.listeners.add(cb); return () => f.listeners.delete(cb); } }));
vi.mock("../../team/cloud-workspace-account-access", () => ({ hasCloudWorkspaceAccountAccess: () => f.allowed }));
vi.mock("../../../state/cloud-workspace-catalog", () => ({ cloudCatalogGeneration: () => f.generation, cloudWorkspaceOwnerGeneration: () => f.ownerGeneration,
  cloudWorkspaceDocument: (target: { workspaceId: string }) => f.docs.get(target.workspaceId) ?? f.doc,
  subscribeCloudWorkspaces: (cb: () => void) => { f.listeners.add(cb); return () => f.listeners.delete(cb); } }));
vi.mock("../../../state/workspace-store", () => ({ useWorkspaceStore: { getState: () => f.workspace, subscribe: () => () => {} } }));
import { eraseCloudPrompts } from "../../../platform/cloud-prompt-erasure";
import { cloudPromptView, projectCloudPromptSession, cloudPromptTurnActivity } from "../cloud-prompt-presentation";
import { agentActivity, chatAgentActivity } from "../agent-activity";
import { finishedChats } from "../chat-unread";
import { groupMessagesIntoTurns } from "../turn-grouping";
import { CloudPromptRuntime } from "../use-cloud-prompt-outbox";
import { beginCloudComposerSend, registerLiveChatDraftRestorer, setLiveChatDraft } from "../composer-live-drafts";
import type { ComposerDraft } from "../../../state/store";
import { BLANK, useSessionsStore } from "../sessions-store";
import { cloudScopedId, cloudWorkspaceKey } from "../../../platform/bridge/cloud-workspace-key";
import { accountPresentationOwner, bindAccountPresentationOwner } from "../../../platform/account-presentation-cache";
import { retireCloudTranscriptSummaries, visibleTranscriptSummaries } from "../chat-transcript-summaries-cache";
const target = { organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" };
const owner = { ...target, backend: "https://api.example.test", accountId: "account", chatId: "chat" };
const chatId = cloudScopedId(target, "chat"), cwd = cloudWorkspaceKey(target);
let cleanup: (() => void) | undefined;
beforeEach(() => {
  f.toastError.mockClear();
  vi.useFakeTimers(); vi.stubGlobal("window", new EventTarget());
  f.generation = 1; f.ownerGeneration = 1; f.apis.clear(); f.docs.clear(); f.accountId = "account"; f.allowed = true; f.listeners.clear();
  f.doc = { status: "ready", capabilities: { promptOutbox: 1 }, deletedAt: null };
  f.workspace = { activeChatId: chatId, chats: [{ id: chatId, folder: cwd, agentId: "codex", model: "gpt-6-luna", effort: "low" }] };
  useSessionsStore.setState({ sessions: { [chatId]: { ...BLANK, agentId: "codex", cwd, transcriptState: "resident" } }, executionToChatId: {}, pendingLocalTurns: {}, cancellingChats: new Set() });
  const records = new Map<string, PromptJournalRecord>();
  f.journal = { read: async owner => records.get(promptOwnerKey(owner)) ?? emptyPromptJournal(owner),
    change: async (owner, update) => { const record = update(records.get(promptOwnerKey(owner)) ?? emptyPromptJournal(owner)); records.set(promptOwnerKey(owner), record); return record; },
    owners: async () => [...records.values()].map(record => record.owner), erase: async owner => { records.delete(promptOwnerKey(owner)); } };
  const rows: CloudV2PromptStatus[] = [];
  f.api = { enqueue: vi.fn(async (payload: CloudV2Prompt) => {
    const receipt = { workspaceId: target.workspaceId, chatId: "chat", userMessageId: payload.userMessageId, epoch: "0", sequence: String(rows.length + 1), acceptedAt: new Date(1).toISOString(), workspaceState: "running" as const };
    rows.push({ payload, receipt, state: "queued", cancelRequested: false }); return receipt;
  }), list: vi.fn(async () => ({ epoch: "0", items: rows, nextAfter: null })), stop: vi.fn(async () => ({ chatId: "chat", epoch: "1" })) };
});
afterEach(() => { cleanup?.(); cleanup = undefined; vi.useRealTimers(); vi.unstubAllGlobals(); });

it("releases parked status reads only for the workspace that became ready", async () => {
  const second = { ...target, workspaceId: "33333333-3333-4333-8333-333333333333" };
  const secondChat = cloudScopedId(second, "other"), secondCwd = cloudWorkspaceKey(second);
  f.doc = { ...f.doc, status: "starting" };
  f.workspace.chats.push({ id: secondChat, folder: secondCwd, agentId: "codex" });
  useSessionsStore.setState({ sessions: { ...useSessionsStore.getState().sessions,
    [secondChat]: { ...BLANK, agentId: "codex", cwd: secondCwd, transcriptState: "resident" } } });
  const rows: CloudV2PromptStatus[] = [];
  const other = { enqueue: vi.fn(async (payload: CloudV2Prompt) => {
    const receipt = { workspaceId: second.workspaceId, chatId: "other", userMessageId: payload.userMessageId,
      epoch: "0", sequence: "1", acceptedAt: new Date(1).toISOString(), workspaceState: "starting" as const };
    rows.push({ payload, receipt, state: "queued", cancelRequested: false }); return receipt;
  }), list: vi.fn(async () => ({ epoch: "0", items: rows, nextAfter: null })), stop: vi.fn() };
  f.apis.set("other", other);
  const runtime = new CloudPromptRuntime(); cleanup = runtime.start();
  await runtime.send(chatId, { text: "first" }, { id: "first" });
  await runtime.send(secondChat, { text: "second" }, { id: "second" });
  for (const listener of f.listeners) listener();
  await vi.advanceTimersByTimeAsync(20_000);
  f.api.list.mockClear(); other.list.mockClear();
  f.docs.set(target.workspaceId, { ...f.doc, status: "ready" });
  for (const listener of f.listeners) listener();
  await vi.advanceTimersByTimeAsync(1);
  expect(f.api.list).toHaveBeenCalledTimes(1);
  expect(other.list).not.toHaveBeenCalled();
});

it("saves the frozen selection without a live execution, accepts only after the committed HTTPS receipt, and sends exactly once", async () => {
  const runtime = new CloudPromptRuntime(); cleanup = runtime.start(); const accepted = vi.fn();
  await runtime.send(chatId, { text: "ok" }, { id: "one", accepted });
  expect(accepted).toHaveBeenCalledOnce();
  expect(useSessionsStore.getState().sessions[chatId]?.cloudOutbox?.rows[0]).toMatchObject({ text: "ok", id: "one" });
  await vi.advanceTimersByTimeAsync(0);
  expect(f.api.enqueue).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ chatId: "chat", userMessageId: "one", model: "gpt-6-luna", effort: "low" }));
  expect(useSessionsStore.getState().pendingLocalTurns[chatId]).toBe("one");
  expect(useSessionsStore.getState().sessions[chatId]?.cloudOutbox?.states.one).toBe("queued");
});
it("freezes Plan on the first durable send before a live execution or metadata mirror exists", async () => {
  f.workspace.chats[0] = { ...f.workspace.chats[0], permissionMode: "plan", lastModeId: "read-only" };
  const runtime = new CloudPromptRuntime(), preparing = deferred<void>();
  const sending = runtime.send(chatId, { text: "Plan the change", cloudQueue: {
    prepareDurable: async () => { await preparing.promise; return { text: "Plan the change" }; },
  } as never }, { id: "plan-first", deferDelivery: true });
  await vi.advanceTimersByTimeAsync(0);
  f.workspace.chats[0] = { ...f.workspace.chats[0], permissionMode: "danger", lastModeId: "full-access" };
  preparing.resolve(); await sending;
  expect(useSessionsStore.getState().sessions[chatId]?.sessionId).toBeNull();
  const saved = await f.journal.read(owner);
  expect(saved.entries[0]?.payload).toMatchObject({ userMessageId: "plan-first", permissionMode: "plan" });
  expect(f.api.enqueue).not.toHaveBeenCalled();
});
it.each(["approve", "reject"] as const)("allows %s after a definitive plan admission refusal", async decision => {
  const reviewId = "33333333-3333-4333-8333-333333333333";
  f.workspace.chats[0].agentId = "claude";
  f.api.enqueue.mockRejectedValueOnce(Object.assign(new Error("Decision refused"), { status: 400 }));
  const runtime = new CloudPromptRuntime();
  cleanup = runtime.start();
  const refused = vi.fn();
  await runtime.send(chatId, { text: "Reject plan" }, {
    id: "refused", planReview: { id: reviewId, decision: "reject" }, accepted: refused,
  });
  expect(refused).not.toHaveBeenCalled();
  expect((await f.journal.read(owner)).entries[0]).toMatchObject({ phase: "refused" });

  runtime.observe({ type: "ENGINE_READY", instanceId: "replacement-worker" } as any);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(f.api.enqueue).toHaveBeenCalledOnce();

  const accepted = vi.fn();
  await runtime.send(chatId, { text: "Review plan" }, {
    id: "second", planReview: { id: reviewId, decision }, accepted,
  });
  expect(accepted).toHaveBeenCalledOnce();
  expect(f.api.enqueue).toHaveBeenCalledTimes(2);
  expect(f.api.enqueue.mock.calls[1][0]).toMatchObject({
    userMessageId: "second", planReview: { id: reviewId, decision },
  });
  expect((await f.journal.read(owner)).entries.map(entry => entry.phase)).toEqual(["refused", "saved"]);
});

it.each(["uncertain", "queued"] as const)("protects a %s plan decision from a conflicting send", async status => {
  const reviewId = "33333333-3333-4333-8333-333333333333";
  f.workspace.chats[0].agentId = "claude";
  if (status === "uncertain") f.api.enqueue.mockRejectedValueOnce(new Error("Response lost"));
  const runtime = new CloudPromptRuntime();
  await runtime.send(chatId, { text: "Reject plan" }, {
    id: "first", planReview: { id: reviewId, decision: "reject" },
  });
  const [entry] = (await f.journal.read(owner)).entries;
  if (status === "uncertain") expect(entry?.phase).toBe("uncertain");
  else expect(entry?.state).toBe("queued");
  await expect(runtime.send(chatId, { text: "Approve plan" }, {
    id: "conflict", planReview: { id: reviewId, decision: "approve" },
  })).rejects.toThrow("Another answer for this plan is awaiting confirmation.");
  expect(f.api.enqueue).toHaveBeenCalledOnce();

  if (status === "uncertain") {
    await runtime.send(chatId, { text: "Reject again" }, {
      id: "retry", planReview: { id: reviewId, decision: "reject" },
    });
    expect(f.api.enqueue.mock.calls[1][0]).toEqual(f.api.enqueue.mock.calls[0][0]);
  }
});

it.each([
  ["visible", "failed", "Couldn’t deliver the plan decision"],
  ["different-review", "failed", undefined],
  ["background", "failed", undefined],
  ["different-account", "failed", undefined],
  ["visible", "interrupted", "Plan decision interrupted"],
  ["visible", "cancelled", "Plan decision cancelled"],
] as const)("reports an ended plan decision once (%s, %s)", async (scenario, terminal, notice) => {
  const reviewId = "33333333-3333-4333-8333-333333333333";
  f.workspace.chats[0].agentId = "claude";
  useSessionsStore.getState().patchSession(chatId, { agentId: "claude", messages: [{
    id: "tool", kind: "tool", toolCallId: "tool", title: "ExitPlanMode", toolKind: "switch_mode", status: "pending", createdAt: 1, updatedAt: 1,
    rawInput: { plan: "Make the change" }, rawOutput: { zerosPlanReview: scenario === "different-review" ? "other" : reviewId },
  }] });
  const runtime = new CloudPromptRuntime(); cleanup = runtime.start();
  await runtime.send(chatId, { text: "Approve plan" }, { id: "decision", planReview: { id: reviewId, decision: "approve" } });
  await vi.advanceTimersByTimeAsync(1);
  const page = await f.api.list();
  if (scenario === "background") f.workspace.activeChatId = null;
  if (scenario === "different-account") {
    f.accountId = "other"; f.generation++;
    f.api = { ...f.api, list: vi.fn(async () => ({ epoch: "0", items: [], nextAfter: null })) };
    for (const listener of f.listeners) listener();
  }
  page.items[0].state = terminal;
  runtime.refresh(chatId);
  await vi.advanceTimersByTimeAsync(1_001);
  runtime.observe({ type: "ENGINE_READY", instanceId: "replacement-worker" } as any);
  runtime.refresh(chatId);
  await vi.advanceTimersByTimeAsync(1_001);
  expect(f.toastError).toHaveBeenCalledTimes(notice ? 1 : 0);
  if (notice) {
    expect(f.toastError).toHaveBeenCalledWith(notice, expect.any(Object));
    expect(useSessionsStore.getState().sessions[chatId]?.cloudOutbox?.states.decision).toBe(terminal);
    expect(useSessionsStore.getState().sessions[chatId]?.messages[0]).toMatchObject({ status: "pending" });
  }
});
it("omits the optional mode on legacy full-access sends and freezes it when the exact session advertises modes", async () => {
  const runtime = new CloudPromptRuntime();
  await runtime.send(chatId, { text: "Legacy send" }, { id: "legacy", deferDelivery: true });
  expect((await f.journal.read(owner)).entries[0]?.payload).not.toHaveProperty("permissionMode");
  useSessionsStore.getState().patchSession(chatId, { availableModes: [{ id: "read-only", name: "Plan" }, { id: "full-access", name: "Full access" }] });
  await runtime.send(chatId, { text: "Full access" }, { id: "full", deferDelivery: true });
  expect((await f.journal.read(owner)).entries[1]?.payload).toHaveProperty("permissionMode", "bypass");
});
it("freezes the displayed native mode while its chat metadata mirror is delayed", async () => {
  const runtime = new CloudPromptRuntime();
  const availableModes = [{ id: "read-only", name: "Plan" }, { id: "full-access", name: "Full access" }];
  f.workspace.chats[0] = { ...f.workspace.chats[0], permissionMode: "danger", lastModeId: "full-access" };
  useSessionsStore.getState().patchSession(chatId, { availableModes, currentModeId: "read-only" });
  await runtime.send(chatId, { text: "Continue planning" }, { id: "native-plan", deferDelivery: true });
  expect((await f.journal.read(owner)).entries[0]?.payload).toHaveProperty("permissionMode", "plan");
  f.workspace.chats[0] = { ...f.workspace.chats[0], permissionMode: "plan", lastModeId: "read-only" };
  useSessionsStore.getState().patchSession(chatId, { currentModeId: "full-access" });
  await runtime.send(chatId, { text: "Implement" }, { id: "native-full", deferDelivery: true });
  expect((await f.journal.read(owner)).entries[1]?.payload).toHaveProperty("permissionMode", "bypass");
});
it("preserves an exact saved Plan mode while a warming session still reports its default", async () => {
  const runtime = new CloudPromptRuntime();
  f.workspace.chats[0] = { ...f.workspace.chats[0], permissionMode: "auto", lastModeId: "read-only" };
  useSessionsStore.getState().patchSession(chatId, { status: "warming", currentModeId: "full-access",
    availableModes: [{ id: "read-only", name: "Plan" }, { id: "full-access", name: "Full access" }] });
  await runtime.send(chatId, { text: "Plan" }, { id: "warming-plan", deferDelivery: true });
  expect((await f.journal.read(owner)).entries[0]?.payload).toHaveProperty("permissionMode", "plan");
});
it("retries a failed Plan send with the user's current full-access selection", async () => {
  f.workspace.chats[0] = { ...f.workspace.chats[0], permissionMode: "plan", lastModeId: "read-only" };
  const runtime = new CloudPromptRuntime(); cleanup = runtime.start();
  await runtime.send(chatId, { text: "Plan" }, { id: "plan" });
  const page = await f.api.list(); page.items[0].state = "failed";
  f.workspace.chats[0] = { ...f.workspace.chats[0], permissionMode: "danger", lastModeId: "full-access" };
  useSessionsStore.getState().patchSession(chatId, { availableModes: [{ id: "read-only", name: "Plan" }, { id: "full-access", name: "Full access" }] });
  expect(await runtime.recover(chatId, "plan", true)).toBe(true);
  await vi.advanceTimersByTimeAsync(1);
  expect(f.api.enqueue.mock.calls[1]?.[0]).toMatchObject({ permissionMode: "bypass" });
});
it("retries a failed send on the agent the chat switched to in place", async () => {
  const runtime = new CloudPromptRuntime(); cleanup = runtime.start();
  await runtime.send(chatId, { text: "Build it" }, { id: "before-switch" });
  const original = f.api.enqueue.mock.calls[0]?.[0]?.agentId;
  const switched = original === "codex" ? "claude" : "codex";
  const page = await f.api.list(); page.items[0].state = "failed";
  f.workspace.chats[0] = { ...f.workspace.chats[0], agentId: switched, model: "switched-model" };
  expect(await runtime.recover(chatId, "before-switch", true)).toBe(true);
  await vi.advanceTimersByTimeAsync(1);
  expect(f.api.enqueue.mock.calls[1]?.[0]).toMatchObject({ agentId: switched, model: "switched-model" });
});
it("freezes the retry's mode before refreshing the failed receipt", async () => {
  f.workspace.chats[0] = { ...f.workspace.chats[0], permissionMode: "plan", lastModeId: "read-only" };
  const runtime = new CloudPromptRuntime();
  await runtime.send(chatId, { text: "Plan" }, { id: "plan" });
  await vi.advanceTimersByTimeAsync(1);
  const page = await f.api.list(); page.items[0].state = "failed";
  const gate = deferred<typeof page>(); let reading = false;
  f.api.list.mockImplementationOnce(() => { reading = true; return gate.promise; });
  useSessionsStore.getState().patchSession(chatId, { availableModes: [{ id: "read-only", name: "Plan" }, { id: "full-access", name: "Full access" }] });
  f.workspace.chats[0] = { ...f.workspace.chats[0], permissionMode: "danger", lastModeId: "full-access" };
  const recovering = runtime.recover(chatId, "plan", true);
  await vi.advanceTimersByTimeAsync(0);
  expect(reading).toBe(true);
  f.workspace.chats[0] = { ...f.workspace.chats[0], permissionMode: "plan", lastModeId: "read-only" };
  gate.resolve(page); expect(await recovering).toBe(true);
  await vi.advanceTimersByTimeAsync(1);
  expect(f.api.enqueue.mock.calls[1]?.[0]).toMatchObject({ permissionMode: "bypass" });
});
it("does not borrow mode support from another agent or a replaced workspace", async () => {
  const runtime = new CloudPromptRuntime();
  const availableModes = [{ id: "plan", name: "Plan" }, { id: "bypass", name: "Full access" }];
  useSessionsStore.getState().patchSession(chatId, { agentId: "claude", availableModes, currentModeId: "plan" });
  await runtime.send(chatId, { text: "Codex" }, { id: "agent", deferDelivery: true });
  expect((await f.journal.read(owner)).entries[0]?.payload).not.toHaveProperty("permissionMode");
  useSessionsStore.getState().patchSession(chatId, { agentId: "codex", cwd: "/local", availableModes, currentModeId: "read-only" });
  await runtime.send(chatId, { text: "Cloud" }, { id: "owner", deferDelivery: true });
  expect((await f.journal.read(owner)).entries[1]?.payload).not.toHaveProperty("permissionMode");
});
it("resumes privately saved work when a cold capability catalog arrives under the same account generation", async () => {
  await f.journal.change(owner, record => ({ ...record, nextOrder: 1, entries: [{ order: 0, phase: "pending", updatedAt: 1,
    payload: { chatId: "chat", userMessageId: "one", agentId: "codex", prompt: [{ type: "text", text: "ok" }], startedAt: 1 } }] }));
  f.doc = undefined; const runtime = new CloudPromptRuntime(); cleanup = runtime.start();
  await vi.advanceTimersByTimeAsync(0); expect(f.api.enqueue).not.toHaveBeenCalled();
  f.doc = { status: "ready", capabilities: { promptOutbox: 1 }, deletedAt: null };
  for (const cb of f.listeners) cb(); await vi.advanceTimersByTimeAsync(1);
  expect(f.api.enqueue).toHaveBeenCalledOnce();
});
it("keeps Local Personal, organization-local, capability-absent and foreign-account sends on their own paths", async () => {
  const runtime = new CloudPromptRuntime();
  for (const folder of ["/personal", "/organization-local"]) {
    f.workspace.chats = [{ id: chatId, folder, agentId: "codex" }]; expect(runtime.available(chatId)).toBe(false);
  }
  f.workspace.chats = [{ id: chatId, folder: cwd, agentId: "codex" }]; f.doc.capabilities = {};
  expect(runtime.available(chatId)).toBe(false); f.doc.capabilities = { promptOutbox: 1 }; f.allowed = false;
  expect(runtime.available(chatId)).toBe(false); expect(f.api.enqueue).not.toHaveBeenCalled();
});
it("settles a mid-turn worker restart from its interrupted receipt without replay or a hanging working indicator", async () => {
  const runtime = new CloudPromptRuntime(); cleanup = runtime.start();
  await runtime.send(chatId, { text: "ok" }, { id: "one" }); await vi.advanceTimersByTimeAsync(1);
  const page = await f.api.list(); page.items[0].state = "accepted";
  runtime.refresh(chatId); await vi.advanceTimersByTimeAsync(1);
  expect(useSessionsStore.getState().sessions[chatId]?.status).toBe("streaming");
  page.items[0].state = "interrupted";
  runtime.observe({ type: "ENGINE_READY", instanceId: "replacement-worker" } as any);
  await vi.advanceTimersByTimeAsync(1);
  const slot = useSessionsStore.getState().sessions[chatId]!;
  expect(slot).toMatchObject({ status: "ready", activeTurnStartedAt: null });
  expect(slot.cloudOutbox?.rows[0]?.recoveryFailure?.message).toBe("The worker restarted before this turn finished");
  expect(f.api.enqueue).toHaveBeenCalledTimes(1);
});
it("without the live connection, re-reads the running turn's stored history every 5 s until it ends", async () => {
  const historyChanged = vi.fn();
  const runtime = new CloudPromptRuntime(historyChanged); cleanup = runtime.start();
  await runtime.send(chatId, { text: "ok" }, { id: "one" }); await vi.advanceTimersByTimeAsync(1);
  const page = await f.api.list(); page.items[0].state = "accepted";
  runtime.refresh(chatId); await vi.advanceTimersByTimeAsync(1);
  expect(useSessionsStore.getState().sessions[chatId]?.cloudOutbox?.activeId).toBe("one");
  historyChanged.mockClear();
  // No bridge reaches the VM (w-3): stored history is read on the bounded clock, not on every status poll.
  await vi.advanceTimersByTimeAsync(10_000);
  expect(historyChanged.mock.calls.filter(([id]) => id === chatId).length).toBeGreaterThanOrEqual(2);
  expect(historyChanged.mock.calls.length).toBeLessThanOrEqual(3);
  page.items[0].state = "completed";
  runtime.refresh(chatId); await vi.advanceTimersByTimeAsync(1);
  historyChanged.mockClear();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(historyChanged).not.toHaveBeenCalled();
});
it("retains a refusal, sends the next message, and adopts a restarted execution for only the known message", async () => {
  const runtime = new CloudPromptRuntime(); cleanup = runtime.start();
  f.api.enqueue.mockRejectedValueOnce(Object.assign(new Error("sensitive diagnostic"), { status: 409 }));
  await runtime.send(chatId, { text: "one" }, { id: "one" }); await runtime.send(chatId, { text: "two" }, { id: "two" });
  await vi.advanceTimersByTimeAsync(1);
  expect(useSessionsStore.getState().sessions[chatId]?.cloudOutbox?.rows[0]).toMatchObject({ id: "one", recoveryFailure: { message: expect.stringMatching(/retry/i) } });
  expect(f.api.enqueue).toHaveBeenCalledTimes(2);
  const update = { type: "AGENT_SESSION_UPDATE", chatId, agentId: "codex", executionId: "replacement", notification: { sessionId: "replacement",
    update: { sessionUpdate: "turn_state", turnId: "two", state: "running", startedAt: 1 } } } as any;
  runtime.observe(update); useSessionsStore.getState().applyBridgeUpdate({ ...update.notification, chatId });
  expect(useSessionsStore.getState().sessions[chatId]).toMatchObject({ executionId: "replacement", status: "streaming", foregroundTurnId: "two" });
  runtime.observe({ ...update, executionId: "foreign", notification: { ...update.notification, update: { ...update.notification.update, turnId: "unknown" } } });
  expect(useSessionsStore.getState().sessions[chatId]?.executionId).toBe("replacement");
});
it("confirms idle Stop without a bridge or an error banner", async () => {
  const runtime = new CloudPromptRuntime(); cleanup = runtime.start();
  await runtime.stop(chatId); await vi.advanceTimersByTimeAsync(1);
  expect(f.api.stop).toHaveBeenCalledTimes(1);
  expect(useSessionsStore.getState().sessions[chatId]).toMatchObject({ cloudStop: undefined, error: null, activeTurnStartedAt: null });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(yes => { resolve = yes; });
  return { promise, resolve };
}
it("shows the first privately committed cloud prompt in sibling transcript pills before HTTPS", async () => {
  bindAccountPresentationOwner(accountPresentationOwner(owner.backend, owner.accountId));
  retireCloudTranscriptSummaries();
  const response = deferred<never>(); f.api.enqueue.mockReturnValue(response.promise);
  const runtime = new CloudPromptRuntime();
  const sending = runtime.send(chatId, { text: "Research the project" }, { id: "one" });
  await vi.advanceTimersByTimeAsync(0);
  expect(useSessionsStore.getState().sessions[chatId]?.cloudOutbox?.rows[0]?.id).toBe("one");
  const rows = visibleTranscriptSummaries(cwd, [], cloudScopedId(target, "sibling"));
  response.resolve(undefined as never); await sending;
  bindAccountPresentationOwner(null); retireCloudTranscriptSummaries();
  expect(rows).toMatchObject([{ chatId, summary: "Research the project", userMessageCount: 1 }]);
});
it("publishes the head bubble and its pending-turn indicator in one snapshot after journal commit, before HTTPS", async () => {
  vi.setSystemTime(10_000);
  const runtime = new CloudPromptRuntime();
  const journalGate = deferred<void>(), networkGate = deferred<void>();
  const change = f.journal.change, enqueue = f.api.enqueue.getMockImplementation();
  f.journal.change = async (owner, update) => { await journalGate.promise; return change(owner, update); };
  f.api.enqueue.mockImplementation(async (payload: CloudV2Prompt) => { await networkGate.promise; return enqueue(payload); });
  const snapshots: ReturnType<typeof useSessionsStore.getState>[] = [];
  const unsubscribe = useSessionsStore.subscribe(state => snapshots.push(state));
  const send = runtime.send(chatId, { text: "Start immediately" }, { id: "one" });
  await Promise.resolve();
  expect(useSessionsStore.getState().sessions[chatId]?.cloudOutbox?.rows ?? []).toEqual([]);
  expect(f.api.enqueue).not.toHaveBeenCalled();
  journalGate.resolve();
  // The HTTPS call is the held boundary, not a clock tick or a renderer effect.
  for (let step = 0; step < 100 && !f.api.enqueue.mock.calls.length; step++) await Promise.resolve();
  const published = snapshots.filter(state => state.sessions[chatId]?.cloudOutbox?.rows.some(row => row.id === "one"));
  unsubscribe();
  networkGate.resolve(); await send;
  expect(published.length).toBeGreaterThan(0);
  for (const state of published) {
    const slot = state.sessions[chatId]!;
    expect(state.pendingLocalTurns[chatId]).toBe("one");
    expect(slot.activeTurnStartedAt).toBe(10_000);
    expect(agentActivity(slot, state.pendingLocalTurns[chatId])).toBe("running");
    const turns = groupMessagesIntoTurns(projectCloudPromptSession(slot).messages);
    expect(cloudPromptTurnActivity(slot, turns, 0)).toMatchObject({ active: true, activityTail: true });
  }
});

it("notifies the composer only after its private commit and bubble publication while HTTPS stays pending", async () => {
  const runtime = new CloudPromptRuntime(), commit = deferred<void>(), https = deferred<void>();
  const change = f.journal.change, enqueue = f.api.enqueue.getMockImplementation(), accepted = vi.fn();
  const committed = vi.fn(() => {
    expect(useSessionsStore.getState().sessions[chatId]?.cloudOutbox?.rows[0]?.id).toBe("one");
    expect(useSessionsStore.getState().sessions[chatId]?.cloudOutbox?.states).toEqual({});
    expect(useSessionsStore.getState().pendingLocalTurns[chatId]).toBe("one");
  });
  f.journal.change = async (owner, update) => { await commit.promise; return change(owner, update); };
  f.api.enqueue.mockImplementation(async (payload: CloudV2Prompt) => { await https.promise; return enqueue(payload); });
  let finished = false;
  const options = { id: "one", committed, accepted };
  const sending = runtime.send(chatId, { text: "Saved on this device" }, options).then(() => { finished = true; });
  await vi.advanceTimersByTimeAsync(0);
  expect(committed).not.toHaveBeenCalled();
  commit.resolve(); await vi.advanceTimersByTimeAsync(0);
  try {
    expect(f.api.enqueue).toHaveBeenCalledOnce();
    expect(committed).toHaveBeenCalledOnce();
    expect(accepted).not.toHaveBeenCalled();
    expect(finished).toBe(false);
  } finally { https.resolve(); await sending; }
  expect(committed).toHaveBeenCalledOnce();
  expect(accepted).toHaveBeenCalledOnce();
});

it("never releases the composer when its private journal commit fails", async () => {
  const runtime = new CloudPromptRuntime(), committed = vi.fn(), accepted = vi.fn();
  f.journal.change = async () => { throw new Error("Private storage failed"); };
  const options = { id: "one", committed, accepted };
  await expect(runtime.send(chatId, { text: "Keep this draft" }, options)).rejects.toThrow("Private storage failed");
  expect(committed).not.toHaveBeenCalled(); expect(accepted).not.toHaveBeenCalled();
  expect(useSessionsStore.getState().sessions[chatId]?.cloudOutbox?.rows ?? []).toEqual([]);
  expect(f.api.enqueue).not.toHaveBeenCalled();
});

it("gives only the running-VM head a pending clock, and restores that clock from saved send time", async () => {
  vi.setSystemTime(10_000);
  const runtime = new CloudPromptRuntime();
  await runtime.send(chatId, { text: "first" }, { id: "one", deferDelivery: true });
  vi.setSystemTime(12_000);
  await runtime.send(chatId, { text: "later" }, { id: "two", deferDelivery: true });
  const before = useSessionsStore.getState();
  expect(before.pendingLocalTurns[chatId]).toBe("one");
  expect(before.sessions[chatId]?.activeTurnStartedAt).toBe(10_000);
  useSessionsStore.setState({ sessions: { [chatId]: { ...BLANK, cwd, agentId: "codex", transcriptState: "resident" } }, pendingLocalTurns: {} });
  const restarted = new CloudPromptRuntime();
  await restarted.send(chatId, { text: "last" }, { id: "three", deferDelivery: true });
  expect(useSessionsStore.getState().pendingLocalTurns[chatId]).toBe("one");
  expect(useSessionsStore.getState().sessions[chatId]?.activeTurnStartedAt).toBe(10_000);
  expect(f.api.enqueue).not.toHaveBeenCalled();
});

it.each(["provisioning", "waking", "stopped"])("keeps the unavailable %s VM in Starting workspace without a provider clock", async status => {
  f.doc.status = status;
  const runtime = new CloudPromptRuntime();
  await runtime.send(chatId, { text: "wait" }, { id: "one", deferDelivery: true });
  const state = useSessionsStore.getState(), slot = state.sessions[chatId]!;
  expect(state.pendingLocalTurns[chatId]).toBeUndefined();
  expect(agentActivity(slot)).toBeNull();
  expect(slot.cloudOutbox?.rows[0]?.queued).toBe(true);
  expect(slot.cloudSendWait).toMatchObject({ state: "waiting", phase: "starting-workspace" });
});

it("shows the bubble immediately but finishes Send only after the control plane commits it", async () => {
  const runtime = new CloudPromptRuntime(); cleanup = runtime.start();
  const gate = deferred<void>(), enqueue = f.api.enqueue.getMockImplementation(), accepted = vi.fn();
  f.api.enqueue.mockImplementation(async (payload: CloudV2Prompt) => { await gate.promise; return enqueue(payload); });
  let finished = false;
  const send = runtime.send(chatId, { text: "ok" }, { id: "one", accepted }).then(() => { finished = true; });
  await vi.advanceTimersByTimeAsync(1);
  expect(useSessionsStore.getState().sessions[chatId]?.cloudOutbox?.rows[0]).toMatchObject({ id: "one", text: "ok" });
  expect(f.api.enqueue).toHaveBeenCalledOnce();
  expect(finished).toBe(false); expect(accepted).not.toHaveBeenCalled();
  gate.resolve(); await send;
  expect(accepted).toHaveBeenCalledOnce();
  expect((await f.journal.read(owner)).entries[0]?.receipt?.userMessageId).toBe("one");
});
it("never acknowledges a lost HTTPS reply as cloud saved, and repairs it with the same message id", async () => {
  const runtime = new CloudPromptRuntime(); cleanup = runtime.start(); const accepted = vi.fn();
  f.api.enqueue.mockRejectedValueOnce(new Error("offline"));
  await runtime.send(chatId, { text: "ok" }, { id: "one", accepted });
  expect(accepted).not.toHaveBeenCalled();
  expect(useSessionsStore.getState().sessions[chatId]?.cloudOutbox?.rows[0]?.recoveryFailure?.message).toContain("Saved on this device");
  await vi.advanceTimersByTimeAsync(2_001);
  expect(f.api.enqueue.mock.calls.map(([payload]: [CloudV2Prompt]) => payload.userMessageId)).toEqual(["one", "one"]);
  expect((await f.journal.read(owner)).entries[0]?.receipt?.userMessageId).toBe("one");
});
it.each(["account", "workspace"])("fences a held receipt across %s A to B to A without accepting it into the new owner", async boundary => {
  const runtime = new CloudPromptRuntime(); cleanup = runtime.start();
  const gate = deferred<void>(), enqueue = f.api.enqueue.getMockImplementation(), accepted = vi.fn();
  f.api.enqueue.mockImplementation(async (payload: CloudV2Prompt) => { await gate.promise; return enqueue(payload); });
  const send = runtime.send(chatId, { text: "ok" }, { id: "one", accepted }).catch(() => {});
  await vi.advanceTimersByTimeAsync(1); expect(f.api.enqueue).toHaveBeenCalledOnce();
  if (boundary === "account") f.generation += 2; else f.ownerGeneration += 2;
  gate.resolve(); await send; await vi.advanceTimersByTimeAsync(1);
  expect(accepted).not.toHaveBeenCalled();
  expect((await f.journal.read(owner)).entries[0]?.receipt).toBeUndefined();
});
it("restores more than 64 saved chats in bounded batches even with no mounted transcript", async () => {
  f.workspace = { activeChatId: null, chats: [] }; useSessionsStore.setState({ sessions: {}, executionToChatId: {} });
  for (let index = 0; index < 70; index++) {
    const native = `saved-${index}`, key = { ...owner, chatId: native };
    const payload: CloudV2Prompt = { chatId: native, userMessageId: native, agentId: "codex", prompt: [{ type: "text", text: "ok" }], startedAt: 1 };
    await f.journal.change(key, record => ({ ...record, nextOrder: 1, entries: [{ order: 0, phase: "pending", updatedAt: 1, payload }] }));
    const receipt = { workspaceId: owner.workspaceId, chatId: native, userMessageId: native, sequence: String(index + 1), epoch: "0", acceptedAt: new Date(1).toISOString(), workspaceState: "running" as const };
    f.apis.set(native, { enqueue: vi.fn(async () => receipt), list: async () => ({ epoch: "0", items: [{ receipt, payload, state: "completed", cancelRequested: false }], nextAfter: null }), stop: vi.fn() });
  }
  const runtime = new CloudPromptRuntime(); cleanup = runtime.start();
  await vi.advanceTimersByTimeAsync(100);
  expect([...f.apis.values()].filter(api => api.enqueue.mock.calls.length === 1)).toHaveLength(70);
});
it("bounds close confirmation even when its Stop HTTP response never arrives", async () => {
  const runtime = new CloudPromptRuntime(); cleanup = runtime.start();
  const gate = deferred<{ chatId: string; epoch: string }>(); f.api.stop.mockImplementationOnce(() => gate.promise);
  let result: boolean | undefined;
  const closing = runtime.confirmStop(chatId).then(value => { result = value; });
  await vi.advanceTimersByTimeAsync(15_001);
  expect(result).toBe(false);
  gate.resolve({ chatId: "chat", epoch: "1" }); await closing;
});

it("erases a confirmed deleted chat and fences a held response without touching another account", async () => {
  const other = { ...owner, accountId: "other-account" };
  await f.journal.change(other, record => ({ ...record, nextOrder: 1, entries: [{ order: 0, phase: "pending", updatedAt: 1,
    payload: { chatId: "chat", userMessageId: "other", agentId: "codex", prompt: [{ type: "text", text: "private" }], startedAt: 1 } }] }));
  const runtime = new CloudPromptRuntime(); cleanup = runtime.start();
  const gate = deferred<void>(), enqueue = f.api.enqueue.getMockImplementation();
  f.api.enqueue.mockImplementation(async (payload: CloudV2Prompt) => { await gate.promise; return enqueue(payload); });
  const pending = runtime.send(chatId, { text: "ok" }, { id: "one" }).catch(() => {});
  await vi.advanceTimersByTimeAsync(1); expect(f.api.enqueue).toHaveBeenCalledOnce();
  eraseCloudPrompts({ ...target, chatId: "chat" }); await vi.advanceTimersByTimeAsync(1);
  gate.resolve(); await pending; await vi.advanceTimersByTimeAsync(1);
  expect((await f.journal.read(owner)).entries).toEqual([]);
  expect((await f.journal.read(other)).entries[0]?.payload.userMessageId).toBe("other");
});

it("retains confirmed same-chat bubbles while reopening the private journal", async () => {
  const record = await f.journal.change(owner, record => ({ ...record, nextOrder: 1, entries: [{ order: 0, phase: "pending", updatedAt: 1,
    payload: { chatId: "chat", userMessageId: "one", agentId: "codex", prompt: [{ type: "text", text: "keep" }], startedAt: 1 } }] }));
  const retained = cloudPromptView(record, "ready"); useSessionsStore.getState().patchSession(chatId, { cloudOutbox: retained });
  const gate = deferred<void>(), read = f.journal.read;
  f.journal.read = async owner => { await gate.promise; return read(owner); };
  const runtime = new CloudPromptRuntime(); cleanup = runtime.start(); await vi.advanceTimersByTimeAsync(1);
  expect(useSessionsStore.getState().sessions[chatId]?.cloudOutbox).toBe(retained);
  gate.resolve(); await vi.advanceTimersByTimeAsync(1);
  expect(useSessionsStore.getState().sessions[chatId]?.cloudOutbox?.rows.map(row => row.text)).toEqual(["keep"]);
});

it("stops immediately with journal and HTTPS held, then restores the recorded click boundary after reload", async () => {
  vi.setSystemTime(10_000);
  const runtime = new CloudPromptRuntime(); cleanup = runtime.start();
  await runtime.send(chatId, { text: "one" }, { id: "one" });
  const page = await f.api.list(); page.items[0].state = "accepted";
  runtime.refresh(chatId); await vi.advanceTimersByTimeAsync(1);
  const journalGate = deferred<void>(), stopGate = deferred<{ chatId: string; epoch: string }>(), change = f.journal.change;
  f.journal.change = async (owner, update) => { await journalGate.promise; return change(owner, update); };
  f.api.stop.mockImplementationOnce(() => stopGate.promise);
  vi.setSystemTime(30_000);
  const stopping = runtime.stop(chatId);
  const immediate = useSessionsStore.getState();
  expect(agentActivity(immediate.sessions[chatId], immediate.pendingLocalTurns[chatId])).toBeNull();
  expect(immediate.sessions[chatId]?.cloudTurnPresentations?.one).toMatchObject({ startedAt: 10_000, endedAt: 30_000, status: "cancelled" });
  expect(f.api.stop).not.toHaveBeenCalled();
  journalGate.resolve(); await vi.advanceTimersByTimeAsync(1);
  expect(f.api.stop).toHaveBeenCalledExactlyOnceWith("0");
  cleanup?.(); cleanup = undefined;
  useSessionsStore.setState({ sessions: { [chatId]: { ...BLANK, cwd, agentId: "codex", transcriptState: "resident" } }, pendingLocalTurns: {} });
  vi.setSystemTime(80_000);
  const reopened = new CloudPromptRuntime(); cleanup = reopened.start();
  f.api.stop.mockImplementation(() => stopGate.promise);
  await vi.advanceTimersByTimeAsync(1);
  const restored = useSessionsStore.getState();
  expect(restored.sessions[chatId]?.cloudTurnPresentations?.one).toMatchObject({ startedAt: 10_000, endedAt: 30_000, status: "cancelled" });
  expect(agentActivity(restored.sessions[chatId], restored.pendingLocalTurns[chatId])).toBeNull();
  stopGate.resolve({ chatId: "chat", epoch: "1" }); await stopping;
});

it("keeps a newly sent follow-up behind the Stop fence while presenting only its own clock", async () => {
  vi.setSystemTime(10_000);
  const runtime = new CloudPromptRuntime(); cleanup = runtime.start();
  await runtime.send(chatId, { text: "first" }, { id: "one" });
  const page = await f.api.list(); page.items[0].state = "accepted";
  runtime.refresh(chatId); await vi.advanceTimersByTimeAsync(1);
  const stopGate = deferred<{ chatId: string; epoch: string }>(); f.api.stop.mockImplementationOnce(() => stopGate.promise);
  vi.setSystemTime(30_000);
  const stopped = runtime.stop(chatId); await vi.advanceTimersByTimeAsync(1);
  expect(f.api.stop).toHaveBeenCalledOnce();
  vi.setSystemTime(35_000);
  const followUp = runtime.send(chatId, { text: "second" }, { id: "two" });
  await vi.advanceTimersByTimeAsync(1);
  const state = useSessionsStore.getState(), slot = state.sessions[chatId]!;
  expect(f.api.enqueue.mock.calls.map(([payload]: [CloudV2Prompt]) => payload.userMessageId)).toEqual(["one"]);
  expect(state.pendingLocalTurns[chatId]).toBe("two");
  expect(slot.cloudStop?.turnId).toBe("one");
  const turns = groupMessagesIntoTurns(projectCloudPromptSession(slot).messages);
  expect(cloudPromptTurnActivity(slot, turns, 0)).toMatchObject({ active: false, presentation: { endedAt: 30_000 } });
  expect(cloudPromptTurnActivity(slot, turns, 1)).toMatchObject({ active: true, startedAt: 35_000 });
  stopGate.resolve({ chatId: "chat", epoch: "1" }); await vi.advanceTimersByTimeAsync(0); await Promise.all([stopped, followUp]);
});

it.each([403, 408, 503])("reconciles a Stop HTTP %s without dropping the epoch fence", async status => {
  vi.setSystemTime(10_000);
  const runtime = new CloudPromptRuntime(); cleanup = runtime.start();
  await runtime.send(chatId, { text: "first" }, { id: "one" });
  const page = await f.api.list(); page.items[0].state = "accepted";
  runtime.refresh(chatId); await vi.advanceTimersByTimeAsync(1);
  f.api.stop.mockRejectedValueOnce(Object.assign(new Error("private transport diagnostic"), { status }));
  await runtime.stop(chatId);
  const state = useSessionsStore.getState(), slot = state.sessions[chatId]!;
  expect(slot.cloudStop?.state).toBe(status === 403 ? "failed" : "unconfirmed");
  expect(agentActivity(slot, state.pendingLocalTurns[chatId])).toBe(status === 403 ? "running" : null);
  expect((await f.journal.read(owner)).stop).toMatchObject({ throughEpoch: "0" });
  expect(JSON.stringify(slot)).not.toContain("private transport diagnostic");
});

it("keeps an uncertain Stop visibly ended after its observation deadline without starting a second operation", async () => {
  const runtime = new CloudPromptRuntime(); cleanup = runtime.start();
  await runtime.send(chatId, { text: "first" }, { id: "one" });
  const page = await f.api.list(); page.items[0].state = "accepted";
  runtime.refresh(chatId); await vi.advanceTimersByTimeAsync(1);
  const gate = deferred<{ chatId: string; epoch: string }>(); f.api.stop.mockImplementationOnce(() => gate.promise);
  const first = runtime.stop(chatId), second = runtime.stop(chatId);
  await vi.advanceTimersByTimeAsync(15_001);
  const state = useSessionsStore.getState();
  expect(f.api.stop).toHaveBeenCalledOnce();
  expect(state.sessions[chatId]?.cloudStop?.state).toBe("unconfirmed");
  expect(agentActivity(state.sessions[chatId], state.pendingLocalTurns[chatId])).toBeNull();
  gate.resolve({ chatId: "chat", epoch: "1" }); await Promise.all([first, second]);
});

it("waits behind a legacy native turn before starting the new durable head's clock", async () => {
  vi.setSystemTime(10_000);
  useSessionsStore.getState().patchSession(chatId, { status: "streaming", executionId: "legacy-route", foregroundTurnId: "legacy", activeTurnStartedAt: 1_000,
    messages: [{ id: "legacy", kind: "text", role: "user", text: "Legacy work", createdAt: 1_000 }] });
  const runtime = new CloudPromptRuntime(); cleanup = runtime.start();
  await runtime.send(chatId, { text: "next" }, { id: "one", deferDelivery: true });
  const queued = useSessionsStore.getState(), slot = queued.sessions[chatId]!;
  expect(slot.foregroundTurnId).toBe("legacy");
  expect(queued.pendingLocalTurns[chatId]).toBeUndefined();
  const turns = groupMessagesIntoTurns(projectCloudPromptSession(slot).messages);
  expect(cloudPromptTurnActivity(slot, turns, 1).active).toBe(false);
  vi.setSystemTime(20_000);
  useSessionsStore.getState().applyBridgeUpdate({ sessionId: "legacy-route", update: {
    sessionUpdate: "turn_state", turnId: "legacy", state: "completed", startedAt: 1_000, stopReason: "end_turn",
  } });
  await vi.advanceTimersByTimeAsync(0);
  const promoted = useSessionsStore.getState();
  expect(promoted.pendingLocalTurns[chatId]).toBe("one");
  expect(promoted.sessions[chatId]?.cloudTurnPresentations?.one?.startedAt).toBe(20_000);
});

it("does not adopt a late stopped turn's old route over an active successor", async () => {
  const runtime = new CloudPromptRuntime(); cleanup = runtime.start();
  await runtime.send(chatId, { text: "first" }, { id: "one", deferDelivery: true });
  useSessionsStore.getState().presentCloudStop(chatId);
  await runtime.send(chatId, { text: "second" }, { id: "two", deferDelivery: true });
  useSessionsStore.getState().patchSession(chatId, { foregroundTurnId: "two", executionId: "successor", status: "streaming", activeTurnStartedAt: Date.now() });
  runtime.observe({ type: "AGENT_SESSION_UPDATE", chatId, agentId: "codex", executionId: "retired", notification: { sessionId: "retired",
    update: { sessionUpdate: "turn_state", turnId: "one", state: "running", startedAt: 1 } } } as any);
  expect(useSessionsStore.getState().sessions[chatId]?.executionId).toBe("successor");
});

it("publishes the successor's pending owner atomically when the older receipt settles", async () => {
  const runtime = new CloudPromptRuntime(); cleanup = runtime.start();
  await runtime.send(chatId, { text: "first" }, { id: "one" });
  await runtime.send(chatId, { text: "next" }, { id: "two", deferDelivery: true });
  const page = await f.api.list(); page.items[0].state = "completed";
  const snapshots: Array<string | undefined> = [];
  const stop = useSessionsStore.subscribe(state => {
    if (state.sessions[chatId]?.foregroundTurnId === "two") snapshots.push(state.pendingLocalTurns[chatId]);
  });
  runtime.refresh(chatId); await vi.advanceTimersByTimeAsync(1); stop();
  expect(snapshots.length).toBeGreaterThan(0);
  expect(snapshots.every(id => id === "two")).toBe(true);
  expect(useSessionsStore.getState().pendingLocalTurns[chatId]).toBe("two");
});

it("retains the same Stop operation when native completion wins before receipt retirement", async () => {
  const runtime = new CloudPromptRuntime(); cleanup = runtime.start();
  await runtime.send(chatId, { text: "first" }, { id: "one" });
  const page = await f.api.list(); page.items[0].state = "accepted";
  runtime.refresh(chatId); await vi.advanceTimersByTimeAsync(1);
  await runtime.stop(chatId);
  const operationId = useSessionsStore.getState().sessions[chatId]!.cloudStop!.operationId;
  useSessionsStore.getState().recordCloudTurnEnd(chatId, "one", { source: "native", status: "completed", stopReason: "end_turn" });
  await vi.advanceTimersByTimeAsync(0);
  expect(useSessionsStore.getState().sessions[chatId]?.cloudStop?.operationId).toBe(operationId);
  expect((await f.journal.read(owner)).entries[0].presentation).toMatchObject({ status: "completed", operationId });
});

it("preserves native provider failure when its still-accepted receipt is republished", async () => {
  const runtime = new CloudPromptRuntime(); cleanup = runtime.start();
  await runtime.send(chatId, { text: "first" }, { id: "one" });
  const page = await f.api.list(); page.items[0].state = "accepted";
  runtime.refresh(chatId); await vi.advanceTimersByTimeAsync(1);
  const failure = { kind: "protocol-error" as const, stage: "prompt" as const, message: "The provider failed." };
  useSessionsStore.getState().patchSession(chatId, { executionId: "route", failure, status: "failed" });
  useSessionsStore.getState().applyBridgeUpdate({ sessionId: "route", update: {
    sessionUpdate: "turn_state", turnId: "one", state: "failed", startedAt: 1,
  } });
  await vi.advanceTimersByTimeAsync(0);
  expect(useSessionsStore.getState().sessions[chatId]).toMatchObject({ status: "failed", failure });
});

it("restores native completion over a lagging cancelled receipt without relabeling it as stopped", async () => {
  await f.journal.change(owner, record => ({ ...record, nextOrder: 1, entries: [{ order: 0, phase: "saved", state: "cancelled", updatedAt: 40_000,
    payload: { chatId: "chat", userMessageId: "one", agentId: "codex", prompt: [{ type: "text", text: "first" }], startedAt: 10_000 },
    presentation: { startedAt: 10_000, endedAt: 30_000, status: "completed", source: "native", stopReason: "end_turn" },
  }] }));
  const runtime = new CloudPromptRuntime(); cleanup = runtime.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(useSessionsStore.getState().sessions[chatId]?.cloudTurnPresentations?.one).toMatchObject({
    status: "completed", stopReason: "end_turn", startedAt: 10_000, endedAt: 30_000,
  });
});

it("keeps Stop unconfirmed if storage fails after its request could have succeeded", async () => {
  const runtime = new CloudPromptRuntime(); cleanup = runtime.start();
  await runtime.send(chatId, { text: "first" }, { id: "one" });
  const page = await f.api.list(); page.items[0].state = "accepted";
  runtime.refresh(chatId); await vi.advanceTimersByTimeAsync(1);
  const change = f.journal.change;
  let failed = false;
  f.journal.change = (owner, update) => failed ? Promise.reject(new Error("Private storage failed")) : change(owner, update);
  f.api.stop.mockImplementationOnce(async () => { failed = true; return { chatId: "chat", epoch: "1" }; });
  await runtime.stop(chatId);
  const state = useSessionsStore.getState();
  expect(state.sessions[chatId]?.cloudStop?.state).toBe("unconfirmed");
  expect(agentActivity(state.sessions[chatId], state.pendingLocalTurns[chatId])).toBeNull();
  expect(state.sessions[chatId]?.cloudTurnPresentations?.one?.status).toBe("cancelled");
});

it("shows a message kept for a workspace that is still being created in the chat's first slot", async () => {
  f.doc = { ...f.doc, status: "provisioning" };
  useSessionsStore.setState({ sessions: { [chatId]: { ...BLANK, cwd, transcriptState: "resident" } } });
  const runtime = new CloudPromptRuntime(); cleanup = runtime.start(); const committed = vi.fn();
  await runtime.send(chatId, { text: "first" }, { id: "first", committed });
  const slot = () => useSessionsStore.getState().sessions[chatId]!;
  expect(committed).toHaveBeenCalledOnce();
  expect(projectCloudPromptSession(slot()).messages).toEqual([expect.objectContaining({ id: "first", text: "first", queued: true })]);
  expect(slot().cloudSendWait).toMatchObject({ state: "waiting", phase: "starting-workspace", turnId: "first" });
  f.doc = { ...f.doc, status: "ready" };
  for (const listener of f.listeners) listener();
  await vi.advanceTimersByTimeAsync(0);
  expect(projectCloudPromptSession(slot()).messages).toEqual([expect.not.objectContaining({ queued: true })]);
  expect(slot()).toMatchObject({ foregroundTurnId: "first", cloudSendWait: undefined });
});

/** Another of this person's devices: its own saved messages, the same server. */
function device() {
  const records = new Map<string, PromptJournalRecord>();
  f.journal = { read: async owner => records.get(promptOwnerKey(owner)) ?? emptyPromptJournal(owner),
    change: async (owner, update) => { const record = update(records.get(promptOwnerKey(owner)) ?? emptyPromptJournal(owner)); records.set(promptOwnerKey(owner), record); return record; },
    owners: async () => [...records.values()].map(record => record.owner), erase: async owner => { records.delete(promptOwnerKey(owner)); } };
  return { runtime: new CloudPromptRuntime(), entries: () => records.get(promptOwnerKey(owner))?.entries ?? [] };
}
/** The server keeps one message for each id. */
function keepOneForEachId() {
  const accept = f.api.enqueue.getMockImplementation()!;
  f.api.enqueue.mockImplementation(async (payload: CloudV2Prompt) => {
    const page = await f.api.list(), row = page.items.find((item: CloudV2PromptStatus) => item.receipt.userMessageId === payload.userMessageId);
    if (row && JSON.stringify(row.payload) !== JSON.stringify(payload)) throw Object.assign(new Error("prompt_conflict"), { status: 409 });
    return row ? row.receipt : accept(payload);
  });
}
it("leaves one message on the server when two devices resume the same turn in the same moment", async () => {
  keepOneForEachId();
  const first = device(), second = device();
  await first.runtime.send(chatId, { text: "Build it" }, { id: "limited" });
  const page = await f.api.list(); page.items[0].state = "failed";
  // Both have read that nothing follows the stopped message before either sends.
  expect(await first.runtime.recover(chatId, "limited", false)).toBe(false);
  expect(await second.runtime.recover(chatId, "limited", false)).toBe(false);
  await Promise.all([first.runtime.recover(chatId, "limited", true, { id: "resume-1-limited", lastStop: null }),
    vi.advanceTimersByTimeAsync(5).then(() => second.runtime.recover(chatId, "limited", true, { id: "resume-1-limited", lastStop: null }))]);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(page.items.map((item: CloudV2PromptStatus) => item.receipt.userMessageId)).toEqual(["limited", "resume-1-limited"]);
  for (const { entries } of [first, second])
    expect(entries().filter(entry => entry.payload.userMessageId.startsWith("resume-")).length).toBeLessThanOrEqual(1);
});
it("ends a resume when any later message exists, but still lets the person retry", async () => {
  const { runtime } = device(), phone = device();
  await runtime.send(chatId, { text: "Build it" }, { id: "limited" });
  const page = await f.api.list(); page.items[0].state = "failed";
  await phone.runtime.send(chatId, { text: "Do this instead" }, { id: "from-the-phone" });
  // Already answered: a device that never saw it keeps no copy of it, only how far it has read.
  page.items[1].state = "completed";
  f.api.enqueue.mockClear();
  expect(await runtime.recover(chatId, "limited", true, { id: "resume-1-limited", lastStop: null })).toBe(true);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(f.api.enqueue).not.toHaveBeenCalled();
  expect(await runtime.recover(chatId, "limited", true)).toBe(true);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(f.api.enqueue).toHaveBeenCalledOnce();
  expect(f.api.enqueue.mock.calls[0]![0].userMessageId).not.toMatch(/^resume-/);
});
describe("a resume that the server refuses because someone stopped the workspace", () => {
  const STOPPED = "2026-12-26T01:00:00.000Z";
  const refuse = () => f.api.enqueue.mockImplementationOnce(async () => { throw Object.assign(new Error("stopped"), { status: 409, code: "workspace_stopped" }); });
  const limited = async () => {
    const here = device();
    await here.runtime.send(chatId, { text: "Build it" }, { id: "limited" });
    (await f.api.list()).items[0].state = "failed";
    await vi.advanceTimersByTimeAsync(5_000);
    f.api.enqueue.mockClear();
    return here;
  };
  const ids = (entries: () => PromptJournalRecord["entries"]) => entries().map(entry => entry.payload.userMessageId);
  it("leaves nothing behind, asks once, and lets the person resume or write afterwards", async () => {
    const { runtime, entries } = await limited(); refuse();
    await runtime.recover(chatId, "limited", true, { id: "resume-1-limited", lastStop: null });
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(f.api.enqueue.mock.calls).toEqual([[expect.objectContaining({ userMessageId: "resume-1-limited" }), null]]);
    expect(ids(entries)).toEqual(["limited"]);
    expect(projectCloudPromptSession(useSessionsStore.getState().sessions[chatId]!).messages.map(message => message.id)).toEqual(["limited"]);
    await runtime.recover(chatId, "limited", true, { id: "resume-1-limited", lastStop: STOPPED });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(f.api.enqueue).toHaveBeenLastCalledWith(expect.objectContaining({ userMessageId: "resume-1-limited" }), STOPPED);
    expect(ids(entries)).toEqual(["limited", "resume-1-limited"]);
  });
  it.each(["at once", "after the network came back"])("puts the chat back as it was, %s, without calling it finished", async (when) => {
    const { runtime } = await limited(), slot = () => useSessionsStore.getState().sessions[chatId]!;
    const shown = () => { const { status, activeTurnStartedAt, cloudSendWait, cloudTurnPresentations, lastStopReason, error, failure } = slot();
      return { status, activeTurnStartedAt, cloudSendWait, cloudTurnPresentations, lastStopReason, error, failure, activity: chatAgentActivity(slot(), useSessionsStore.getState().pendingLocalTurns[chatId]) }; };
    const before = shown(), finished: string[] = [], seen: unknown[] = [];
    const stop = useSessionsStore.subscribe((next, prev) => { finished.push(...finishedChats(prev, next)); seen.push(next.sessions[chatId]?.status); });
    if (when !== "at once") f.api.enqueue.mockImplementationOnce(async () => { throw new Error("offline"); });
    refuse();
    await runtime.recover(chatId, "limited", true, { id: "resume-1-limited", lastStop: null });
    if (when !== "at once") {
      await vi.advanceTimersByTimeAsync(10);
      f.doc = { ...f.doc, status: "stopped" };
      for (const listener of f.listeners) listener();
    }
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    stop();
    expect(f.api.enqueue).toHaveBeenCalledTimes(when === "at once" ? 1 : 2);
    expect(seen).toContain("streaming");
    expect(shown()).toEqual(before);
    expect(useSessionsStore.getState().pendingLocalTurns).toEqual({});
    expect(finished).toEqual([]);
    // The next message runs and ends as usual.
    f.doc = { ...f.doc, status: "ready" };
    await runtime.send(chatId, { text: "And this" }, { id: "new" }); await vi.advanceTimersByTimeAsync(10);
    expect(slot()).toMatchObject({ status: "streaming", foregroundTurnId: "new" });
    (await f.api.list()).items.at(-1).state = "completed";
    await vi.advanceTimersByTimeAsync(60_000);
    expect(slot().status).toBe("ready");
  });
  it("still names the Stop it knew of when it goes out after a restart", async () => {
    const { runtime, entries } = await limited();
    f.api.enqueue.mockImplementation(async () => { throw new Error("offline"); });
    await runtime.recover(chatId, "limited", true, { id: "resume-1-limited", lastStop: STOPPED }); await vi.advanceTimersByTimeAsync(10);
    f.api.enqueue.mockReset(); f.api.enqueue.mockImplementation(async () => { throw Object.assign(new Error("stopped"), { status: 409, code: "workspace_stopped" }); });
    const reopened = new CloudPromptRuntime(); cleanup = reopened.start();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(new Set(f.api.enqueue.mock.calls.map(([payload, lastStop]: [CloudV2Prompt, unknown]) => `${payload.userMessageId} ${lastStop}`))).toEqual(new Set([`resume-1-limited ${STOPPED}`]));
    expect(ids(entries)).toEqual(["limited"]);
  });
  it("lets go of a chat that the person opened while the answer was still missing", async () => {
    const { runtime } = await limited(); let answer!: () => void;
    f.api.enqueue.mockImplementationOnce(() => new Promise((_resolve, reject) => {
      answer = () => reject(Object.assign(new Error("stopped"), { status: 409, code: "workspace_stopped" })); }));
    await runtime.recover(chatId, "limited", true, { id: "resume-1-limited", lastStop: null }); await vi.advanceTimersByTimeAsync(10);
    const store = useSessionsStore.getState(); expect(store.pendingLocalTurns).toEqual({ [chatId]: "resume-1-limited" });
    // Opening a chat starts its session's state afresh.
    store.setSession(chatId, { ...BLANK, agentId: "codex", cwd, transcriptState: "resident", status: "ready" });
    answer(); await vi.advanceTimersByTimeAsync(10 * 60_000);
    const { sessions, pendingLocalTurns } = useSessionsStore.getState();
    expect(pendingLocalTurns).toEqual({}); expect(chatAgentActivity(sessions[chatId], pendingLocalTurns[chatId])).toBeNull();
  });
  it("isn't sent any more when the app was closed for more than a day before it could go out", async () => {
    const { runtime, entries } = await limited();
    f.api.enqueue.mockImplementation(async () => { throw new Error("offline"); });
    await runtime.recover(chatId, "limited", true, { id: "resume-1-limited", lastStop: null });
    await runtime.send(chatId, { text: "And this" }, { id: "own" }); await vi.advanceTimersByTimeAsync(10);
    expect(ids(entries)).toEqual(["limited", "resume-1-limited", "own"]);
    f.api.enqueue.mockClear(); f.generation++; vi.setSystemTime(Date.now() + 25 * 60 * 60_000);
    const reopened = new CloudPromptRuntime(); cleanup = reopened.start();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(new Set(f.api.enqueue.mock.calls.map(([payload]: [CloudV2Prompt]) => payload.userMessageId))).toEqual(new Set(["own"]));
    expect(ids(entries)).toEqual(["limited", "own"]);
  });
  it("never asks about a message that the person sends", async () => {
    const { runtime } = await limited();
    await runtime.recover(chatId, "limited", true); await vi.advanceTimersByTimeAsync(1_000);
    await runtime.send(chatId, { text: "And this" }, { id: "new" }); await vi.advanceTimersByTimeAsync(1_000);
    expect(f.api.enqueue.mock.calls.map((call: unknown[]) => call.length)).toEqual([1, 1]);
  });
});

it("returns only the authored files and text to the sending chat, setting the current draft aside", async () => {
  f.doc.status = "starting"; f.doc.capabilities.promptTakeBack = 1;
  f.api.takeBack = vi.fn(async () => true);
  const runtime = new CloudPromptRuntime(); cleanup = runtime.start();
  const restore = vi.fn((_draft: ComposerDraft) => true);
  const before = { text: "Draft", attachments: [], json: null };
  setLiveChatDraft(chatId, before);
  const unregister = registerLiveChatDraftRestorer(chatId, restore);
  try {
    await runtime.send(chatId, { text: "Check", bubbleAttachments: [{ kind: "text", name: "notes.md", mimeType: "text/markdown",
      attachmentId: "file", diskPath: ".context/attachments/assets/file/notes.md", delivery: "reference" },
      { kind: "text", name: "design-selection.md", mimeType: "text/markdown", attachmentId: "att-design-context-old" }] }, { id: "waiting" });
    f.workspace.activeChatId = "different";
    await Promise.all([runtime.takeBack(chatId, "waiting", true), runtime.takeBack(chatId, "waiting", true)]);
    expect(f.api.takeBack).toHaveBeenCalledTimes(1);
    expect(restore).toHaveBeenCalledTimes(1);
    expect(restore.mock.calls[0][0]).toMatchObject({ text: "Check", beforeTakeBack: before, attachments: [{ name: "notes.md", contextAttachmentId: "file", owner: { cwd } }] });
    expect(useSessionsStore.getState().sessions[chatId].cloudOutbox?.rows).toEqual([]);
    expect(f.api.stop).not.toHaveBeenCalled();
  } finally { unregister(); setLiveChatDraft(chatId, null); }
});

it("reports the lost race without editing or stopping the running turn", async () => {
  f.doc.capabilities.promptTakeBack = 1;
  f.api.takeBack = vi.fn(async () => false);
  const runtime = new CloudPromptRuntime(); cleanup = runtime.start();
  await runtime.send(chatId, { text: "Work" }, { id: "head" });
  await runtime.send(chatId, { text: "Next" }, { id: "next" });
  await runtime.takeBack(chatId, "next", true);
  expect(f.toastError).toHaveBeenCalledWith("That message was already sent.");
  expect(useSessionsStore.getState().sessions[chatId].foregroundTurnId).toBe("head");
  expect(f.api.stop).not.toHaveBeenCalled();
});

it("retires the optimistic head if the workspace becomes ready during take-back", async () => {
  f.doc.status = "starting"; f.doc.capabilities.promptTakeBack = 1;
  const runtime = new CloudPromptRuntime(); cleanup = runtime.start();
  let finish!: (ok: boolean) => void;
  f.api.takeBack = vi.fn(() => new Promise<boolean>(resolve => { finish = resolve; }));
  await runtime.send(chatId, { text: "Wait" }, { id: "held" });
  const removal = runtime.takeBack(chatId, "held", false);
  await vi.advanceTimersByTimeAsync(0);
  f.doc.status = "ready";
  for (const listener of f.listeners) listener();
  await vi.advanceTimersByTimeAsync(1);
  expect(useSessionsStore.getState().sessions[chatId].foregroundTurnId).toBe("held");
  finish(true);
  await removal;
  expect(useSessionsStore.getState().sessions[chatId]).toMatchObject({ status: "ready", foregroundTurnId: null });
  expect(useSessionsStore.getState().pendingLocalTurns[chatId]).toBeUndefined();
});

it.each([false, true])("recovers an Edit once from status after a lost reply (offline during refresh: %s)", async offline => {
  f.doc.capabilities.promptTakeBack = 1;
  const runtime = new CloudPromptRuntime(); cleanup = runtime.start();
  const restore = vi.fn((_draft: ComposerDraft) => true);
  const unregister = registerLiveChatDraftRestorer(chatId, restore);
  try {
    await runtime.send(chatId, { text: "Work" }, { id: "running" });
    await runtime.send(chatId, { text: "Recover me" }, { id: "held" });
    const page = await f.api.list();
    f.api.takeBack = vi.fn(async () => {
      Object.assign(page.items[1], { state: "cancelled", takeBack: "withdrawn", cancelRequested: true, cancelCause: "user", payload: null });
      if (offline) f.api.list.mockRejectedValueOnce(new Error("offline"));
      throw new Error("timeout");
    });
    await runtime.takeBack(chatId, "held", true);
    if (!offline) {
      expect(f.toastError).not.toHaveBeenCalled();
      expect(restore).toHaveBeenCalledTimes(1);
    }
    runtime.refresh(chatId);
    await vi.advanceTimersByTimeAsync(1000);
    expect(restore).toHaveBeenCalledTimes(1);
    expect(restore.mock.calls[0][0].text).toBe("Recover me");
    expect(useSessionsStore.getState().sessions[chatId].foregroundTurnId).toBe("running");
  } finally { unregister(); setLiveChatDraft(chatId, null); }
});

it("does not read history for a withdrawal or on subsequent sends", async () => {
  f.doc.capabilities.promptTakeBack = 1;
  const history = vi.fn(), runtime = new CloudPromptRuntime(history); cleanup = runtime.start();
  await runtime.send(chatId, { text: "Work" }, { id: "head" });
  await runtime.send(chatId, { text: "Remove" }, { id: "next" });
  history.mockClear();
  f.api.takeBack = vi.fn(async () => true);
  await runtime.takeBack(chatId, "next", false);
  for (let i = 0; i < 5; i++) await runtime.send(chatId, { text: "More" }, { id: "later-" + i });
  expect(history).not.toHaveBeenCalled();
});

it("does not return a message after a failed Edit followed by Delete", async () => {
  f.doc.capabilities.promptTakeBack = 1;
  const runtime = new CloudPromptRuntime(); cleanup = runtime.start();
  const restore = vi.fn(() => true);
  const unregister = registerLiveChatDraftRestorer(chatId, restore);
  try {
    await runtime.send(chatId, { text: "Work" }, { id: "head" });
    await runtime.send(chatId, { text: "Next" }, { id: "next" });
    f.api.takeBack = vi.fn(async () => true).mockRejectedValueOnce(new Error("offline"));
    await runtime.takeBack(chatId, "next", true);
    expect(f.toastError).toHaveBeenCalledWith("Couldn’t take back the message. Try again.");
    await runtime.takeBack(chatId, "next", false);
    expect(f.api.takeBack).toHaveBeenCalledTimes(2);
    expect(restore).not.toHaveBeenCalled();
  } finally { unregister(); setLiveChatDraft(chatId, null); }
});

it("returns an Edit once after reloading between the request and its reply", async () => {
  f.doc.capabilities.promptTakeBack = 1;
  const runtime = new CloudPromptRuntime(); cleanup = runtime.start();
  const requested = deferred<void>(), reply = deferred<boolean>();
  f.api.takeBack = vi.fn(async () => { requested.resolve(); return reply.promise; });
  const restore = vi.fn((_draft: ComposerDraft) => true);
  const unregister = registerLiveChatDraftRestorer(chatId, restore);
  try {
    await runtime.send(chatId, { text: "Work" }, { id: "head" });
    await runtime.send(chatId, { text: "Keep this" }, { id: "held" });
    const page = await f.api.list();
    const editing = runtime.takeBack(chatId, "held", true);
    await requested.promise;
    cleanup();
    const reloaded = new CloudPromptRuntime(); cleanup = reloaded.start();
    await vi.advanceTimersByTimeAsync(100);
    expect(restore).not.toHaveBeenCalled();
    Object.assign(page.items[1], { state: "cancelled", takeBack: "withdrawn", cancelRequested: true, cancelCause: "user", payload: null });
    reloaded.refresh(chatId);
    await vi.advanceTimersByTimeAsync(1000);
    expect(restore).toHaveBeenCalledTimes(1);
    expect(restore.mock.calls[0][0].text).toBe("Keep this");
    reply.resolve(true);
    await editing;
    cleanup();
    cleanup = new CloudPromptRuntime().start();
    await vi.advanceTimersByTimeAsync(1000);
    expect(restore).toHaveBeenCalledTimes(1);
    expect(f.api.takeBack).toHaveBeenCalledTimes(1);
  } finally { reply.resolve(true); unregister(); setLiveChatDraft(chatId, null); }
});

it.each(["", "Typed later"])("only sets aside what remains after the other send commits (%s)", async text => {
  f.doc.capabilities.promptTakeBack = 1;
  const runtime = new CloudPromptRuntime(); cleanup = runtime.start();
  const restore = vi.fn((_draft: ComposerDraft) => true);
  const unregister = registerLiveChatDraftRestorer(chatId, restore);
  const release = beginCloudComposerSend(chatId);
  try {
    await runtime.send(chatId, { text: "Work" }, { id: "head" });
    await runtime.send(chatId, { text: "Edit me" }, { id: "held" });
    setLiveChatDraft(chatId, { text: "Sending", attachments: [] });
    f.api.takeBack = vi.fn(async () => true);
    const editing = runtime.takeBack(chatId, "held", true);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.api.takeBack).toHaveBeenCalledOnce();
    expect(restore).not.toHaveBeenCalled();
    setLiveChatDraft(chatId, { text, attachments: [] });
    release();
    await editing;
    expect(restore).toHaveBeenCalledOnce();
    expect(restore.mock.calls[0][0].beforeTakeBack?.text).toBe(text || undefined);
  } finally { release(); unregister(); setLiveChatDraft(chatId, null); }
});
