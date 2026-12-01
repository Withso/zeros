import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { afterEach, expect, it, vi } from "vitest";
import { isCloudWorkspace } from "../../../platform/bridge/cloud-workspace-key";
import { agentActivity } from "../agent-activity";
import { hasBackgroundAgentWork } from "../background-task-state";
import { closeActivityForSession } from "../session-close-lifecycle";
import { BLANK, useSessionsStore } from "../sessions-store";
import { invalidateTranscriptRequest, shouldEvictTranscriptPayload } from "../transcript-retention";
import { TranscriptRereads } from "../transcript-rereads";

const path = new URL("../sessions-provider.tsx", import.meta.url);
const source = ts.createSourceFile(path.pathname, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let callback = "";
let releaseEffect = "";
function visit(node: ts.Node) {
  if (ts.isVariableDeclaration(node) && node.name.getText(source) === "evictUnretainedTranscripts" &&
      node.initializer && ts.isCallExpression(node.initializer)) callback = node.initializer.arguments[0].getText(source);
  if (ts.isCallExpression(node) && node.expression.getText(source) === "useEffect" &&
      node.arguments[0]?.getText(source).includes("releaseArchivedSessionRef.current =")) {
    releaseEffect = node.arguments[0].getText(source);
  }
  ts.forEachChild(node, visit);
}
visit(source);
expect(callback).not.toBe("");
const code = ts.transpileModule(`globalThis.evict = ${callback}; globalThis.subscribe = ${releaseEffect || "() => () => {}"};`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

const getStore = useSessionsStore.getState;
afterEach(() => useSessionsStore.setState(useSessionsStore.getInitialState()));

it.each([
  ["Personal Local", "/personal/project", {}],
  ["organization Local", "/organization/project", {}],
  ["organization Cloud legacy", "cloud://org/workspace", {}],
  ["organization Cloud durable", "cloud://org/workspace", { cloudPromptPending: true }],
] as const)("keeps archived %s routing and queue, then releases the settled session", async (_placement, cwd, cloud) => {
  const chatId = "child";
  const message = { id: "text", kind: "text", role: "user", text: "queued", createdAt: 1, queued: true } as const;
  getStore().setSession(chatId, { ...BLANK, cwd, executionId: "native", agentId: "claude",
    status: "streaming", transcriptState: "resident", messages: [message], ...cloud });
  const workspace = { chats: [{ id: chatId, folder: cwd, archived: true }], pendingAutoSend: {} };
  const queue = new Map([[chatId, [message]]]);
  const mapRef = () => ({ current: new Map() });
  const closeSession = vi.fn((id: string, _options?: { reason: "idle-tab" }) => getStore().detachSession(id));
  const getCloseActivity = (id: string, store = getStore()) => {
    const slot = store.sessions[id];
    return closeActivityForSession(slot, {
      localSendInFlight: !!slot?.cloudPromptPending,
      queuedCount: queue.get(id)?.length ?? 0,
    });
  };
  const scheduleEviction = vi.fn(queueMicrotask);
  const context = vm.createContext({
    getStore, invalidateTranscriptRequest, shouldEvictTranscriptPayload, hasBackgroundAgentWork,
    useWorkspaceStore: { getState: () => workspace },
    useSessionsStore, releaseArchivedSessionRef: { current: () => {} },
    isCloudWorkspace, closeSession, getCloseActivity, queueMicrotask: scheduleEviction,
    pendingHydratesRef: { current: new Set() },
    hydrateInFlightRef: mapRef(), reconcileInFlightRef: mapRef(), transcriptRereadsRef: { current: new TranscriptRereads() },
    sendQueueRef: { current: queue }, sendingChatsRef: { current: new Set() },
    cloudSendPreparationRef: { current: new Set() },
    queueHeldRef: mapRef(), ensureInFlightRef: mapRef(), retainedChatIdsRef: { current: new Set() },
  });
  vm.runInContext(code, context);
  const evict = context.evict as () => void;
  context.evictUnretainedTranscripts = evict;
  const unsubscribe = context.subscribe() as () => void;
  try {
    evict();
    expect(getStore().sessions[chatId]).toMatchObject({ executionId: "native", messages: [message], status: "streaming" });
    if (!("cloudPromptPending" in cloud)) expect(agentActivity(getStore().sessions[chatId])).toBe("running");
    expect(queue.get(chatId)).toEqual([message]);
    getStore().patchSession(chatId, { messages: [...getStore().sessions[chatId].messages] });
    expect(scheduleEviction).not.toHaveBeenCalled();

    queue.delete(chatId);
    evict();
    expect(closeSession).not.toHaveBeenCalled();
    if ("cloudPromptPending" in cloud) {
      getStore().patchSession(chatId, { status: "ready" });
      expect(scheduleEviction).not.toHaveBeenCalled();
    }
    getStore().patchSession(chatId, { status: "ready", cloudPromptPending: false, messages: [{ ...message, queued: false }] });
    expect(scheduleEviction).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    const args = isCloudWorkspace(cwd) ? [chatId, { reason: "idle-tab" }] : [chatId];
    expect(closeSession).toHaveBeenCalledExactlyOnceWith(...args);
    expect(getStore().sessions[chatId]).toBeUndefined();
  } finally {
    unsubscribe();
  }
});
