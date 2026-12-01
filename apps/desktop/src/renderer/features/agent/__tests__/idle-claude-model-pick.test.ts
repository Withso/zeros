import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { afterEach, expect, it, vi } from "vitest";
import { cloudScopedId, cloudWorkspaceKey, isCloudWorkspace } from "../../../platform/bridge/cloud-workspace-key";
import { agentActivity } from "../agent-activity";
import { persistTranscriptRow } from "../agent-history-client";
import { buildHarnessSwitchMessage, isHarnessChange, type AgentModelPick } from "../harness-switch";
import { agentFamily } from "../model-catalog";
import { resolveModelConfiguration } from "../model-preferences";
import { closeActivityForSession } from "../session-close-lifecycle";
import { BLANK, useSessionsStore } from "../sessions-store";

const file = new URL("../agent-chat.tsx", import.meta.url);
const ast = ts.createSourceFile(file.pathname, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const callbacks = new Map<string, string>();
const switchCallbacks = ["applyModelInPlace", "recordSwitchRow", "applyModelPick"];
function visit(node: ts.Node) {
  if (ts.isVariableDeclaration(node) && node.initializer && ts.isCallExpression(node.initializer)) {
    const name = node.name.getText(ast);
    if (switchCallbacks.includes(name)) callbacks.set(name, node.initializer.arguments[0].getText(ast));
  }
  if (ts.isJsxAttribute(node) && ["onChange", "onSelectAgentModel"].includes(node.name.getText(ast)) &&
      ts.isJsxSelfClosingElement(node.parent.parent) && node.parent.parent.tagName.getText(ast) === "ModelPill" &&
      node.initializer && ts.isJsxExpression(node.initializer) && node.initializer.expression) {
    callbacks.set(node.name.getText(ast), node.initializer.expression.getText(ast));
  }
  ts.forEachChild(node, visit);
}
visit(ast);
const code = ts.transpileModule(
  [...switchCallbacks, "onChange", "onSelectAgentModel"].map(name => {
    const callback = callbacks.get(name);
    if (!callback) throw new Error(`Missing AgentChat callback ${name}`);
    return `globalThis.${name} = ${callback};`;
  }).join("\n"),
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
).outputText;

const target = {
  organizationId: "10000000-0000-4000-8000-000000000001",
  workspaceId: "10000000-0000-4000-8000-000000000002",
};
const placements = [
  { placement: "Personal Local", folder: "/personal/workspace" },
  { placement: "organization Local", folder: "/organization/workspace" },
  { placement: "organization Cloud", folder: cloudWorkspaceKey(target) },
];
const fromModel = "claude-opus-4-8[1m]";
const toModel = "claude-sonnet-5[1m]";

function setup(folder: string, status: "ready" | "streaming", local = { localSendInFlight: false, queuedCount: 0 }, stagedPick: AgentModelPick | null = null) {
  const chatId = isCloudWorkspace(folder) ? cloudScopedId(target, "chat") : "chat";
  const chatThread = { id: chatId, folder, agentId: "claude", agentName: "Claude", model: fromModel };
  const select = { agentId: "claude", agentName: "Claude", model: toModel };
  const store = useSessionsStore.getState;
  store().setSession(chatId, { ...BLANK, cwd: folder, agentId: "claude", status });
  const setModel = vi.fn();
  const updateConfig = vi.fn();
  const updateChatSettings = vi.fn();
  const stagePick = vi.fn();
  const setStagedPickState = vi.fn();
  const request = vi.fn(async (_request: { op: string; params: { chatId: string; messages: { payload: string }[] } }) =>
    ({ type: "WORKSPACE_RESPONSE", result: { imported: 1 } }));
  const sandbox = vm.createContext({
    chatId, chatThread, conversationStarted: true, stagedPick, setStagedPickState,
    agentSessions: { getCloseActivity: (id: string) => closeActivityForSession(store().sessions[id], local) },
    session: { setModel, updateConfig }, capabilitiesBridge: { request },
    stagePick, updateChatSettings, maybeShowCostBumpToast: vi.fn(),
    useSessionsStore, agentFamily, agentActivity, isHarnessChange, buildHarnessSwitchMessage,
    resolveModelConfiguration, persistTranscriptRow, crypto, console,
  });
  vm.runInContext(code, sandbox);
  const onChange = sandbox.onChange as (model: AgentModelPick["model"]) => void;
  const pickAgent = sandbox.onSelectAgentModel as (pick: AgentModelPick) => void;
  return { pick: (model = toModel) => onChange(model), pickAgent, select, slot: () => store().sessions[chatId], chatId,
    setModel, updateConfig, updateChatSettings, stagePick, setStagedPickState, request };
}

afterEach(() => useSessionsStore.getState().clearAll());

it.each(placements)("applies a pick back to the live idle Claude agent in $placement", ({ folder }) => {
  const h = setup(folder, "ready", undefined, { agentId: "codex", agentName: "Codex", model: "gpt-5.2" });
  h.pickAgent(h.select);
  expect(h.stagePick).not.toHaveBeenCalled();
  expect(h.setStagedPickState).toHaveBeenCalledExactlyOnceWith(null);
  expect(h.setModel).toHaveBeenCalledExactlyOnceWith(toModel);
  expect(h.request).toHaveBeenCalledOnce();
});

it.each(placements)("applies and persists an idle Claude model pick in $placement", ({ folder }) => {
  const h = setup(folder, "ready");
  h.pick();
  expect(h.setModel).toHaveBeenCalledExactlyOnceWith(toModel);
  expect(h.stagePick).not.toHaveBeenCalled();
  expect(h.request).toHaveBeenCalledOnce();
  const [{ op, params }] = h.request.mock.calls[0];
  expect(op).toBe("messages.import");
  expect(params.chatId).toBe(h.chatId);
  expect(params.messages).toHaveLength(1);
  const row = JSON.parse(params.messages[0].payload);
  expect(row).toMatchObject({
    title: "Switched to Sonnet 5", toolKind: "harness_switch",
    rawInput: { fromModel, toModel, harnessChanged: false },
  });
  expect(h.slot().messages).toEqual([row]);
});

it.each(placements)("stages a Claude model pick during a running turn in $placement", ({ folder }) => {
  const h = setup(folder, "streaming");
  const before = h.slot();
  h.pick();
  expect(h.stagePick).toHaveBeenCalledExactlyOnceWith(h.select);
  expect(h.slot()).toBe(before);
  expect(h.setModel).not.toHaveBeenCalled();
  expect(h.updateConfig).not.toHaveBeenCalled();
  expect(h.updateChatSettings).not.toHaveBeenCalled();
  expect(h.request).not.toHaveBeenCalled();
});

it.each(placements)("stages a Claude model pick while the close boundary is busy in $placement", ({ folder }) => {
  for (const activity of [
    { localSendInFlight: true, queuedCount: 0 },
    { localSendInFlight: false, queuedCount: 1 },
  ]) {
    const h = setup(folder, "ready", activity);
    h.pick();
    expect(h.stagePick).toHaveBeenCalledExactlyOnceWith(h.select);
    expect(h.setModel).not.toHaveBeenCalled();
    expect(h.request).not.toHaveBeenCalled();
  }
});

it("does not write a switch row when the user reselects the current model", () => {
  const h = setup(placements[0].folder, "ready");
  h.pick(fromModel);
  expect(h.setModel).toHaveBeenCalledExactlyOnceWith(fromModel);
  expect(h.slot().messages).toEqual([]);
  expect(h.request).not.toHaveBeenCalled();
});
