import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SendQueue } from "../send-queue";
import { BLANK, useSessionsStore } from "../sessions-store";
import { admissionRouteWithoutFlight, bindFailureWasSuperseded, cancelGeneration, cancelledSince, executionActorForRecovery, statusForFailure, resumeFailureInvalidatesBinding } from "../session-reload-lifecycle";
import { isCloudWorkspace } from "../../../platform/bridge/cloud-workspace-key";
import { RuntimeClient } from "../../../platform/bridge/ws-client";
import { WorkspaceRuntimeClient } from "../../../platform/bridge/workspace-runtime-client";
import { resolveBridgeWorkspaceIdForCwd } from "../../../platform/bridge/workspace-id-resolver";
import { classifyRpcError } from "../../../platform/bridge/failure";
import { shouldCancelStalledSessionAdmission } from "../session-admission-policy";
import { canSwitchPristineChat } from "../pristine-chat";
import { remoteGuardGlobals } from "./remote-guard-harness";

const ast = ts.createSourceFile("sessions-provider.tsx", readFileSync(new URL("../sessions-provider.tsx", import.meta.url), "utf8"),
  ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const callbacks: Record<string, string> = {};
let failureSource = "";
function visit(node: ts.Node) {
  if (ts.isFunctionDeclaration(node) && node.name?.getText(ast) === "failureFromAgentError") failureSource = node.getText(ast);
  if (ts.isVariableDeclaration(node) && ["loadIntoChat", "ensureSession"].includes(node.name.getText(ast)) && node.initializer && ts.isCallExpression(node.initializer))
    callbacks[node.name.getText(ast)] = node.initializer.arguments[0].getText(ast);
  ts.forEachChild(node, visit);
}
visit(ast);
if (Object.keys(callbacks).length !== 2) throw new Error("Admission callback missing");
const code = ts.transpileModule(failureSource + "\n" + Object.entries(callbacks).map(([name, callback]) => `globalThis.${name} = ${callback};`).join("\n"),
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
afterEach(() => { useSessionsStore.getState().clearAll(); vi.restoreAllMocks(); });

describe("transcript presentation during session reattachment", () => {
  it.each([
    { typed: true, message: "No live execution for this conversation." },
    { typed: false, message: "No live execution for this conversation." },
    { typed: false, message: "Cloud conversation is unavailable." },
  ])("a binding-free cloud probe keeps an unused chat switchable: $message (typed $typed)", async ({ typed, message }) => {
    const cwd = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222", chatId = "fresh", agentId = "claude";
    const bridge = { request: vi.fn(async () => ({ type: "AGENT_ERROR", agentId, code: typed ? "session-expired" : "CLOUD_V2_ERROR", message,
      ...(typed ? { failure: { kind: "session-expired", stage: "loadSession", agentId, message } } : {}) })) };
    const context: Record<string, unknown> = { BLANK, isCloudWorkspace, cancelGeneration, cancelledSince, executionActorForRecovery,
      Error, classifyRpcError, bindFailureWasSuperseded, shouldCancelStalledSessionAdmission, statusForFailure, resumeFailureInvalidatesBinding,
      getStore: useSessionsStore.getState, sendQueueRef: { current: new SendQueue() }, bridge, ensureInFlightRef: { current: new Map() },
      loadFlightAdoptOnlyRef: { current: new Map() }, loadFlightKeysRef: { current: new Map() }, cancelGenerationsRef: { current: new Map() },
      resolveSpawnCwd: () => cwd, resolveSpawnWorkspaceId: async () => "workspace", evictUnretainedTranscripts: vi.fn(), settleSendQueue: vi.fn() };
    Object.assign(context, remoteGuardGlobals(context));
    vm.runInNewContext(code, context);
    const adopted = await (context.loadIntoChat as (...args: unknown[]) => Promise<boolean>)(chatId, agentId, null, { cwd });
    expect(adopted).toBe(!typed);
    expect(bridge.request).toHaveBeenCalledOnce();
    expect(bridge.request).toHaveBeenCalledWith(expect.objectContaining({ type: "AGENT_LOAD_SESSION", chatId, agentId }), expect.any(Number));
    if (typed) {
      expect(useSessionsStore.getState().sessions[chatId]).toMatchObject({ status: "warming", error: null, failure: null });
      expect(context.settleSendQueue).not.toHaveBeenCalled();
    } else expect(useSessionsStore.getState().sessions[chatId].error).toBe(message);
    const slot = useSessionsStore.getState().sessions[chatId];
    expect(slot).toMatchObject({ messages: [], hasTranscript: false, providerBinding: null, sessionId: null });
    expect(canSwitchPristineChat({ folder: cwd, title: "Untitled" }, slot)).toBe(true);
  });

  it.each(["/personal/project", "/organization/project"])("reattaches silently when startup retires the workspace lookup for %s", async cwd => {
    const chatId = "chat", agentId = "claude";
    const messages = [{ id: "prior", kind: "text" as const, role: "agent" as const, text: "Prior output", createdAt: 1 }];
    const providerBinding = { version: 1 as const, providerId: "claude", kind: "native" as const, resumeId: "durable-thread" };
    useSessionsStore.getState().setSession(chatId, { ...BLANK, cwd, agentId, messages, transcriptState: "resident", providerBinding });
    let finish!: (value: never) => void;
    vi.spyOn(RuntimeClient.prototype, "request").mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const bridge = new WorkspaceRuntimeClient({ open: vi.fn(), workspaces: () => [] });
    const context: Record<string, unknown> = { BLANK, isCloudWorkspace, cancelGeneration, cancelledSince, executionActorForRecovery,
      classifyRpcError, bindFailureWasSuperseded, shouldCancelStalledSessionAdmission, statusForFailure, resumeFailureInvalidatesBinding,
      getStore: useSessionsStore.getState, sendQueueRef: { current: new SendQueue() }, bridge, ensureInFlightRef: { current: new Map() },
      loadFlightAdoptOnlyRef: { current: new Map() }, loadFlightKeysRef: { current: new Map() }, cancelGenerationsRef: { current: new Map() },
      resolveSpawnCwd: () => cwd, getProviderBinaryOverride: () => undefined,
      resolveSpawnWorkspaceId: resolveBridgeWorkspaceIdForCwd, evictUnretainedTranscripts: vi.fn(), settleSendQueue: vi.fn() };
    Object.assign(context, remoteGuardGlobals(context));
    vm.runInNewContext(code, context);
    try {
      const loading = (context.loadIntoChat as (...args: unknown[]) => Promise<unknown>)(chatId, agentId, providerBinding, { cwd });
      (bridge as unknown as { setStatus(status: string): void }).setStatus("connected");
      finish({ type: "WORKSPACE_RESPONSE", op: "workspace.list", result: { workspaces: [] } } as never);
      await loading;
      const settled = useSessionsStore.getState().sessions[chatId];
      expect(settled).toMatchObject({ status: "reconnecting", error: null, failure: null, providerBinding, transcriptState: "resident" });
      expect(settled.messages).toBe(messages);
      expect(context.settleSendQueue).not.toHaveBeenCalled();
    } finally { bridge.dispose(); }
  });

  it.each(["claude", "codex", "cursor"].flatMap(agent => ["loadIntoChat", "ensureSession"].map(action => [agent, action])))(
    "retains exact %s transcript presentation during %s for each placement", async (agentId, action) => {
    for (const cwd of ["/personal/project", "/organization/project", "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222"]) {
      const cloud = isCloudWorkspace(cwd), chatId = "chat";
      const messages = [{ id: "prior", kind: "text" as const, role: "agent" as const, text: "Prior output", createdAt: 1 }];
      const presentation = cloud ? { source: "cache" as const } : null;
      const signatures = cloud ? { prior: "100:fixture" } : undefined;
      useSessionsStore.getState().setSession(chatId, { ...BLANK, cwd, agentId, messages, transcriptState: cloud ? "loading" : "resident",
        transcriptPresentation: presentation, ...(cloud ? { transcriptSource: "worker" as const, transcriptContentSignatures: signatures } : {}) });
      const generations = new Map<string, number>();
      const queue = new SendQueue();
      if (!cloud) queue.pause(chatId, "turn-failed");
      let release!: (id: string) => void;
      const workspace = new Promise<string>(resolve => { release = resolve; });
      const context: Record<string, unknown> = { BLANK, isCloudWorkspace, cancelGeneration, cancelledSince, executionActorForRecovery, admissionRouteWithoutFlight,
        getStore: useSessionsStore.getState, sendQueueRef: { current: queue }, bridge: {}, ensureInFlightRef: { current: new Map() },
        loadFlightAdoptOnlyRef: { current: new Map() }, loadFlightKeysRef: { current: new Map() }, cancelGenerationsRef: { current: generations },
        loadIntoChatRef: { current: null }, ENSURE_SESSION_ATTEMPTS: 1, ENSURE_SESSION_BACKOFF_MS: [0],
        resolveSpawnCwd: () => cwd, getProviderBinaryOverride: () => undefined,
        resolveSpawnWorkspaceId: () => workspace, evictUnretainedTranscripts: vi.fn() };
      Object.assign(context, remoteGuardGlobals(context));
      vm.runInNewContext(code, context);
      const load = context[action] as (...args: unknown[]) => Promise<unknown>;
      const loading = action === "loadIntoChat" ? load(chatId, agentId, null, { cwd }) : load(chatId, agentId, { cwd, force: true });
      const pending = useSessionsStore.getState().sessions[chatId];
      // Cancel and settle the held real callback before assertions so failures
      // cannot leave a provider admission promise behind in the test worker.
      generations.set(chatId, 1); release("workspace"); await loading;
      if (!cloud) expect(pending).toMatchObject({ queuePaused: true, queuePauseReason: "turn-failed" });
      expect(pending.messages).toBe(messages);
      expect(pending.transcriptPresentation).toBe(presentation);
      if (cloud) expect(pending.transcriptSource).toBe("worker");
      if (cloud) expect(pending.transcriptContentSignatures).toBe(signatures);
      expect(pending.transcriptState).toBe(cloud ? "loading" : "resident");
    }
  });
});
