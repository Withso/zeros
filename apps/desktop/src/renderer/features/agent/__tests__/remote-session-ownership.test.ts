import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentCompactMessage, AgentSetModelMessage, AgentStopBackgroundTaskMessage } from "@zeros/protocol/messages";

/** The renderer sends the payload; the bridge stamps envelope fields. */
type Payload<T> = Omit<T, "id" | "source" | "timestamp">;
import { useWorkspaceStore } from "../../../state/workspace-store";
import type { ChatThread } from "../../../state/store";
import { remoteGuardGlobals } from "./remote-guard-harness";
import { modeRefusal, PermissionModeChanges } from "../permission-mode-change";
import { remoteScopedId } from "@zeros/protocol/remote-host";
import { CHAT_NOTES } from "./helpers/chat-notes";

// Run the production agent-action callbacks of sessions-provider with only
// transport, credential and store boundaries replaced. Each remote case must
// stop at the shared ownership guard: no bridge dispatch, no provider, MCP or
// environment-vault preparation, no optimistic session write.
const source = readFileSync(new URL("../sessions-provider.tsx", import.meta.url), "utf8");
const ast = ts.createSourceFile("provider.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const callbackNames = [
  "setMode", "setModel", "compactContext", "stopBackgroundTask", "updateConfig", "setConfigOption", "setGoal", "clearGoal",
  "retrySafetyReview", "openBoundaryPort", "listSessionsFor", "ensureSession", "loadIntoChat", "refreshProviderCapabilities",
  "hydrateChat", "refreshModelCatalog", "respondToPermission", "respondToQuestion", "sendPrompt", "cancel", "isLocalQueueChat",
] as const;
type CallbackName = (typeof callbackNames)[number];
const pieces: string[] = [];
function collect(node: ts.Node): void {
  if (ts.isFunctionDeclaration(node) && node.name?.text === "resolveSpawnCwd") pieces.push(node.getText(ast));
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && (callbackNames as readonly string[]).includes(node.name.text) &&
      node.initializer && ts.isCallExpression(node.initializer))
    pieces.push(`globalThis.${node.name.text} = ${node.initializer.arguments[0]!.getText(ast)};`);
  ts.forEachChild(node, collect);
}
collect(ast);
const code = ts.transpileModule(pieces.join("\n"), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;

const REMOTE = "remote://44444444-4444-4444-8444-444444444444/55555555-5555-4555-8555-555555555555";
const row = (patch: Partial<ChatThread> = {}): ChatThread => ({ id: "chat", folder: "/repo", agentId: "codex", agentName: "Codex",
  model: null, effort: "medium", permissionMode: "auto", title: "Fixture chat", createdAt: 1, updatedAt: 1, ...patch });

function harness(cwd: string) {
  const slot = { agentId: "codex", sessionId: "execution", executionId: "execution", status: "ready", cwd, messages: [],
    currentModeId: "default", initialize: null, providerBinding: { resumeId: "thread" }, transcriptState: "resident" };
  const store = { sessions: { chat: slot } as Record<string, typeof slot>, patchSession: vi.fn(), setSession: vi.fn(), removeSession: vi.fn(),
    applyGoalSnapshot: vi.fn(), hydrateChatPolicies: vi.fn(async () => {}), setWarmAgent: vi.fn() };
  const bridge = { send: vi.fn(), request: vi.fn(async () => ({ type: "AGENT_ERROR", message: "unexpected" })) };
  const credentials = {
    deriveProviderEnv: vi.fn(async () => ({})), deriveMcpSecretEnv: vi.fn(async () => ({})), deriveEnvVaultEnv: vi.fn(async () => ({})),
    resolveSpawnWorkspaceId: vi.fn(async () => "workspace"), getProviderBinaryOverride: vi.fn(() => undefined),
  };
  const context: Record<string, unknown> = {
    ...credentials, bridge, getStore: () => store, useWorkspaceStore, Error, Promise,
    changeSessionConfigOption: vi.fn(async () => {}), drainNextQueued: vi.fn(),
    envForChat: () => ({ ZEROS_MODEL: "gpt" }), agentAppliesConfigLive: () => true, chatEnvDriftKey: () => "key",
    refreshAgentModelCatalog: vi.fn(), getActiveBridge: () => bridge, cloudCatalogGeneration: () => 0,
    isCloudWorkspace: (value: unknown) => typeof value === "string" && value.startsWith("cloud://"),
    cloudReplyOwnership: () => ({}), answerCloudInteraction: vi.fn(), trackAgentPermissionDecided: vi.fn(),
    trackAgentQuestionAnswered: vi.fn(), promptActivityRef: { current: new Map() }, shellOpenUrl: vi.fn(async () => {}),
    externalUrlsForQuestionResponse: () => ["https://example.com/authorize"], deliverOptionalAnswer: vi.fn(async () => {}),
    questionFallbackPrompt: () => "answer", bumpCancelGeneration: vi.fn(), cancelGenerationsRef: { current: new Map() },
    parseCloudScopedId: () => null, flushLocalNotificationsRef: { current: vi.fn() }, sendQueueRef: { current: new Map() }, sendPromptRef: { current: null }, steerQueuedRef: { current: null },
    toast: { error: vi.fn() }, ...CHAT_NOTES, modeRefusal, permissionModeChangesRef: { current: new PermissionModeChanges() },
  };
  Object.assign(context, remoteGuardGlobals(context, vi.fn()));
  vm.runInNewContext(code, context);
  const action = <T = unknown>(name: CallbackName) => context[name] as (...args: unknown[]) => T;
  const nothingCrossed = () => {
    expect(bridge.send).not.toHaveBeenCalled();
    expect(bridge.request).not.toHaveBeenCalled();
    for (const spy of Object.values(credentials)) expect(spy).not.toHaveBeenCalled();
    expect(store.patchSession).not.toHaveBeenCalled();
    expect(store.setSession).not.toHaveBeenCalled();
    expect(store.applyGoalSnapshot).not.toHaveBeenCalled();
    expect(context.changeSessionConfigOption).not.toHaveBeenCalled();
  };
  return { slot, store, bridge, credentials, context, action, nothingCrossed, notify: context.notifyRemoteUnavailable as ReturnType<typeof vi.fn> };
}

const originalChats = useWorkspaceStore.getState().chats;
// The workspace store schedules draft persistence on a renderer timer.
beforeEach(() => { vi.stubGlobal("window", globalThis); });
afterEach(() => { useWorkspaceStore.setState({ chats: originalChats }); vi.unstubAllGlobals(); });

// Session ownership (an ordinary execution id behind a remote cwd) and stored
// chat ownership (the chat row names a remote host) are both remote.
const owners: Array<[string, () => ReturnType<typeof harness>]> = [
  ["a remote session cwd", () => harness(REMOTE)],
  ["a remote stored folder", () => { useWorkspaceStore.setState({ chats: [row({ folder: REMOTE })] }); return harness("/repo"); }],
  ["a remote stored root", () => { useWorkspaceStore.setState({ chats: [row({ rootChatId: `${REMOTE}/root` })] }); return harness("/repo"); }],
];

describe.each(owners)("agent actions for %s", (_label, make) => {
  it.each([
    ["setMode", ["chat", "plan"]], ["setModel", ["chat", "gpt-5"]], ["compactContext", ["chat"]],
    ["stopBackgroundTask", ["chat", "task"]], ["updateConfig", ["chat"]], ["setConfigOption", ["chat", "effort", "high"]],
  ] as Array<[CallbackName, unknown[]]>)("refuses %s with the REMOTE_UNAVAILABLE toast and dispatches nothing", async (name, args) => {
    const h = make();
    await h.action(name)(...args);
    expect(h.notify).toHaveBeenCalledExactlyOnceWith("chat");
    h.nothingCrossed();
  });

  it.each([
    ["setGoal", ["chat", { objective: "Ship" }]], ["clearGoal", ["chat"]], ["retrySafetyReview", ["chat", "retry"]],
    ["openBoundaryPort", ["chat", "port"]],
  ] as Array<[CallbackName, unknown[]]>)("rejects %s as REMOTE_UNAVAILABLE before any request", async (name, args) => {
    const h = make();
    await expect(h.action<Promise<unknown>>(name)(...args)).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
    expect(h.notify).toHaveBeenCalledExactlyOnceWith("chat");
    h.nothingCrossed();
  });

  it("refuses initialization before provider, MCP and environment-vault preparation", async () => {
    const h = make();
    await h.action<Promise<void>>("ensureSession")("chat", "codex", { force: true });
    expect(h.notify).toHaveBeenCalledExactlyOnceWith("chat");
    h.nothingCrossed();
  });

  it("refuses resume before the warming slot and credential preparation, keeping the durable binding", async () => {
    const h = make();
    // true, like the no-bridge path: false would read as a provider miss and
    // clear the chat's binding before falling through to a fresh session.
    expect(await h.action<Promise<boolean>>("loadIntoChat")("chat", "codex", { resumeId: "thread" }, {})).toBe(true);
    expect(h.notify).toHaveBeenCalledExactlyOnceWith("chat");
    h.nothingCrossed();
  });

  it("ends background capability refresh and hydration quietly", async () => {
    const h = make();
    expect(await h.action<Promise<boolean | null>>("refreshProviderCapabilities")("chat")).toBeNull();
    await h.action<Promise<void>>("hydrateChat")("chat");
    expect(h.store.hydrateChatPolicies).not.toHaveBeenCalled();
    expect(h.notify).not.toHaveBeenCalled();
    h.nothingCrossed();
  });
});

describe("remote destinations behind an ordinary Local slot", () => {
  it("refuses a spawn whose explicit cwd is remote before any credential lookup", async () => {
    const h = harness("/repo");
    useWorkspaceStore.setState({ chats: [row()] });
    await h.action<Promise<void>>("ensureSession")("chat", "codex", { cwd: REMOTE, force: true });
    expect(h.notify).toHaveBeenCalledExactlyOnceWith("chat");
    h.nothingCrossed();
  });

  it("refuses a resume whose explicit cwd is remote", async () => {
    const h = harness("/repo");
    expect(await h.action<Promise<boolean>>("loadIntoChat")("chat", "codex", null, { cwd: REMOTE })).toBe(true);
    h.nothingCrossed();
  });

  it("refuses a session listing for a remote cwd", async () => {
    const h = harness("/repo");
    await expect(h.action<Promise<unknown>>("listSessionsFor")("codex", { cwd: REMOTE })).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
    expect(h.bridge.request).not.toHaveBeenCalled();
  });
});

describe("Local sessions keep their route (control)", () => {
  beforeEach(() => { useWorkspaceStore.setState({ chats: [row()] }); });

  it("sends production-shaped model, compaction and background Stop messages", async () => {
    const h = harness("/repo");
    h.action("setModel")("chat", "gpt-5");
    h.action("compactContext")("chat");
    expect(h.bridge.send.mock.calls.map(([message]) => message)).toEqual([
      { type: "AGENT_SET_MODEL", agentId: "codex", executionId: "execution", sessionId: "execution", model: "gpt-5" } satisfies Payload<AgentSetModelMessage>,
      { type: "AGENT_COMPACT", agentId: "codex", executionId: "execution", sessionId: "execution" } satisfies Payload<AgentCompactMessage>,
    ]);
    h.bridge.request.mockResolvedValueOnce({ type: "WORKSPACE_RESPONSE", op: "AGENT_STOP_BACKGROUND_TASK", result: { taskId: "task", accepted: true } } as never);
    await h.action<Promise<void>>("stopBackgroundTask")("chat", "task");
    expect(h.bridge.request).toHaveBeenCalledExactlyOnceWith(
      { type: "AGENT_STOP_BACKGROUND_TASK", agentId: "codex", executionId: "execution", sessionId: "execution", taskId: "task" } satisfies Payload<AgentStopBackgroundTaskMessage>,
      30_000,
    );
    expect(h.notify).not.toHaveBeenCalled();
  });

  it("rejects background Stop with the agent's reason", async () => {
    const h = harness("/repo");
    h.bridge.request.mockResolvedValueOnce({ type: "AGENT_ERROR", message: "Stop the chat to cancel a wake-up." } as never);
    await expect(h.action<Promise<void>>("stopBackgroundTask")("chat", "task")).rejects.toThrow("Stop the chat to cancel a wake-up.");
  });

  it("applies a live configuration update and stamps it", () => {
    const h = harness("/repo");
    h.action("updateConfig")("chat");
    expect(h.bridge.send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: "AGENT_UPDATE_CONFIG", sessionId: "execution" }));
    expect(h.store.patchSession).toHaveBeenCalledExactlyOnceWith("chat", { appliedChatEnvKey: "key" });
  });
});

const REMOTE_EXECUTION = remoteScopedId({ hostId: "44444444-4444-4444-8444-444444444444", workspaceId: "55555555-5555-4555-8555-555555555555" }, "execution");
const WRAPPED_EXECUTION = `cloud:11111111-1111-4111-8111-111111111111:22222222-2222-4222-8222-222222222222:${encodeURIComponent(REMOTE_EXECUTION)}`;
const permission = (request: Record<string, unknown>) => ({ permissionId: "p1", request: { options: [], ...request } });
const question = (request: Record<string, unknown>) => ({ questionId: "q1", request: { blocking: false, questions: [{}], ...request } });
const answer = { outcome: { outcome: "answered", answers: {} } };

describe("a remote execution behind a Local-looking slot", () => {
  beforeEach(() => { useWorkspaceStore.setState({ chats: [row()] }); });

  it.each([
    ["sessionId", REMOTE_EXECUTION], ["executionId", REMOTE_EXECUTION], ["sessionId", WRAPPED_EXECUTION],
  ])("refuses a permission answer whose pending %s is %s before dispatch or settlement", (key, value) => {
    const h = harness("/repo");
    Object.assign(h.slot, { pendingPermission: permission({ [key]: value }), pendingPermissions: [] });
    Object.assign(h.store, { settlePendingPermission: vi.fn() });
    h.action("respondToPermission")("chat", { outcome: { outcome: "cancelled" } });
    expect(h.notify).toHaveBeenCalledExactlyOnceWith("chat");
    expect((h.store as unknown as { settlePendingPermission: ReturnType<typeof vi.fn> }).settlePendingPermission).not.toHaveBeenCalled();
    expect(h.context.trackAgentPermissionDecided).not.toHaveBeenCalled();
    expect(h.context.answerCloudInteraction).not.toHaveBeenCalled();
    h.nothingCrossed();
  });

  it("refuses a question answer before the optional-answer queue or opening any URL", () => {
    const h = harness("/repo");
    Object.assign(h.slot, { pendingQuestions: [question({ executionId: REMOTE_EXECUTION })] });
    h.action("respondToQuestion")("chat", answer, {});
    expect(h.notify).toHaveBeenCalledExactlyOnceWith("chat");
    expect(h.context.deliverOptionalAnswer).not.toHaveBeenCalled();
    expect(h.context.shellOpenUrl).not.toHaveBeenCalled();
    expect(h.context.trackAgentQuestionAnswered).not.toHaveBeenCalled();
    h.nothingCrossed();
  });

  it.each([["the slot's execution", { executionId: REMOTE_EXECUTION }], ["the slot's cwd", { cwd: REMOTE }]])(
    "skips a model catalog refresh for %s without a toast", (_label, patch) => {
      const h = harness("/repo");
      Object.assign(h.slot, patch);
      h.action("refreshModelCatalog")("chat");
      expect(h.context.refreshAgentModelCatalog).not.toHaveBeenCalled();
      expect(h.notify).not.toHaveBeenCalled();
      h.nothingCrossed();
    });

  it("refuses Send before queue admission, the optimistic bubble or credential preparation", async () => {
    const h = harness("/repo");
    Object.assign(h.slot, { executionId: REMOTE_EXECUTION });
    await expect(h.action<Promise<unknown>>("sendPrompt")("chat", "hello")).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
    expect(h.notify).toHaveBeenCalledExactlyOnceWith("chat");
    h.nothingCrossed();
  });

  it("ends Stop at the guard, before any Local notification flush or bridge cancel", async () => {
    const h = harness("/repo");
    Object.assign(h.slot, { sessionId: WRAPPED_EXECUTION });
    await h.action<Promise<void>>("cancel")("chat");
    expect(h.notify).toHaveBeenCalledExactlyOnceWith("chat");
    expect((h.context.flushLocalNotificationsRef as { current: ReturnType<typeof vi.fn> }).current).not.toHaveBeenCalled();
    h.nothingCrossed();
  });

  it("never admits a remote execution to the Local queue journal", () => {
    const h = harness("/repo");
    expect(h.action<boolean>("isLocalQueueChat")("chat")).toBe(true);
    Object.assign(h.slot, { executionId: REMOTE_EXECUTION });
    expect(h.action<boolean>("isLocalQueueChat")("chat")).toBe(false);
    expect(h.notify).not.toHaveBeenCalled();
  });

  it("still answers a Local permission and refreshes a Local model catalog (control)", () => {
    const h = harness("/repo");
    Object.assign(h.slot, { pendingPermission: permission({ sessionId: "execution" }), pendingPermissions: [] });
    Object.assign(h.store, { settlePendingPermission: vi.fn() });
    h.action("respondToPermission")("chat", { outcome: { outcome: "cancelled" } });
    expect(h.bridge.send).toHaveBeenCalledExactlyOnceWith({ type: "AGENT_PERMISSION_RESPONSE", permissionId: "p1", response: { outcome: { outcome: "cancelled" } } });
    h.action("refreshModelCatalog")("chat");
    expect(h.context.refreshAgentModelCatalog).toHaveBeenCalledOnce();
    expect(h.notify).not.toHaveBeenCalled();
  });
});

describe("a refused change of the mode", () => {
  const cloud = "cloud://organization/workspace", again = "Couldn’t change the mode. Try again.", forbidden = "Full access is turned off in Claude’s settings.";
  it.each([
    ["a cloud workspace's own words", cloud, async () => ({ type: "AGENT_ERROR", code: "invalid-params", message: forbidden }), forbidden],
    ["a program's text", cloud, async () => ({ type: "AGENT_ERROR", code: "AGENT_ERROR", message: "TypeError: x" }), again],
    ["an engine on this Mac", "/repo", async () => ({ type: "AGENT_ERROR", code: "protocol-error", message: "Session s1 not found" }), again],
    ["no answer", cloud, async () => { throw new Error("Request timed out"); }, again],
  ])("is said while the agent works, and the picker goes back: %s", async (_label, cwd, answer, words) => {
    const h = harness(cwd);
    h.store.patchSession.mockImplementation((_chat: string, change: object) => { Object.assign(h.slot, change); });
    h.bridge.request.mockImplementation(answer as never);
    await h.action<Promise<void>>("setMode")("chat", "bypass");
    expect((h.context.toast as { error: unknown }).error).toHaveBeenCalledExactlyOnceWith(words);
    // An error kept in the chat would only show once it failed, and count as a failure after a reload.
    expect([h.slot.currentModeId, "error" in h.slot]).toEqual(["default", false]);
  });
});
