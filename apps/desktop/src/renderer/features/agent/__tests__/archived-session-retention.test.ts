import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { afterEach, expect, it } from "vitest";
import { agentActivity } from "../agent-activity";
import { hasBackgroundAgentWork } from "../background-task-state";
import { BLANK, useSessionsStore } from "../sessions-store";
import { invalidateTranscriptRequest, shouldEvictTranscriptPayload } from "../transcript-retention";
import { TranscriptRereads } from "../transcript-rereads";

const path = new URL("../sessions-provider.tsx", import.meta.url);
const source = ts.createSourceFile(path.pathname, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let callback = "";
function visit(node: ts.Node) {
  if (ts.isVariableDeclaration(node) && node.name.getText(source) === "evictUnretainedTranscripts" &&
      node.initializer && ts.isCallExpression(node.initializer)) callback = node.initializer.arguments[0].getText(source);
  ts.forEachChild(node, visit);
}
visit(source);
expect(callback).not.toBe("");
const code = ts.transpileModule(`globalThis.evict = ${callback};`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

const getStore = useSessionsStore.getState;
afterEach(() => useSessionsStore.setState(useSessionsStore.getInitialState()));

it.each([
  ["Personal Local", "/personal/project", {}],
  ["organization Local", "/organization/project", {}],
  ["organization Cloud legacy", "cloud://org/workspace", {}],
  ["organization Cloud durable", "cloud://org/workspace", { cloudPromptPending: true }],
] as const)("keeps archived %s routing and queue, then evicts the settled transcript", (_placement, cwd, cloud) => {
  const chatId = "child";
  const message = { id: "text", kind: "text", role: "user", text: "queued", createdAt: 1, queued: true } as const;
  getStore().setSession(chatId, { ...BLANK, cwd, executionId: "native", agentId: "claude",
    status: "streaming", transcriptState: "resident", messages: [message], ...cloud });
  const chats = [{ id: chatId, archived: true }];
  const queue = new Map([[chatId, [message]]]);
  const mapRef = () => ({ current: new Map() });
  const context = vm.createContext({
    getStore, invalidateTranscriptRequest, shouldEvictTranscriptPayload, hasBackgroundAgentWork,
    useWorkspaceStore: { getState: () => ({ chats }) },
    pendingHydratesRef: { current: new Set() },
    hydrateInFlightRef: mapRef(), reconcileInFlightRef: mapRef(), transcriptRereadsRef: { current: new TranscriptRereads() },
    sendQueueRef: { current: queue }, sendingChatsRef: { current: new Set() },
    cloudSendPreparationRef: { current: new Set() },
    queueHeldRef: mapRef(), ensureInFlightRef: mapRef(), retainedChatIdsRef: { current: new Set() },
  });
  vm.runInContext(code, context);
  const evict = context.evict as () => void;
  evict();
  expect(getStore().sessions[chatId]).toMatchObject({ executionId: "native", messages: [message], status: "streaming" });
  if (!("cloudPromptPending" in cloud)) expect(agentActivity(getStore().sessions[chatId])).toBe("running");
  expect(queue.get(chatId)).toEqual([message]);

  queue.delete(chatId);
  evict();
  expect(getStore().sessions[chatId]).toMatchObject({ executionId: "native", messages: [message] });
  getStore().patchSession(chatId, { status: "ready", cloudPromptPending: false, messages: [{ ...message, queued: false }] });
  evict();
  expect(getStore().sessions[chatId]).toMatchObject({ transcriptState: "cold", messages: [], executionId: "native" });
  chats.pop();
  evict();
  expect(getStore().sessions[chatId]).toBeUndefined();
});
