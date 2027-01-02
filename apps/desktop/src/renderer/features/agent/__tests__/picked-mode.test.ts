// A chat that asks before each step for a device leaves that only when a person
// picks a mode. What the window does by itself when it opens a chat isn't a pick.

import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { expect, it, vi } from "vitest";

const ast = ts.createSourceFile("sessions-provider.tsx", readFileSync(new URL("../sessions-provider.tsx", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const pieces: string[] = [];
(function collect(node: ts.Node): void {
  if (ts.isFunctionDeclaration(node) && node.name?.text === "reconcilePermissionModeAtBind") pieces.push(node.getText(ast));
  if (ts.isVariableDeclaration(node) && node.name.getText(ast) === "setMode" && node.initializer && ts.isCallExpression(node.initializer)) {
    pieces.push(`globalThis.setMode = ${node.initializer.arguments[0]!.getText(ast)};`);
  }
  ts.forEachChild(node, collect);
})(ast);
const code = ts.transpileModule(pieces.join("\n"), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;

function window(answer: object) {
  const slot = { agentId: "claude", sessionId: "live", executionId: "live", currentModeId: "default" };
  const shown: string[] = [];
  const store = { sessions: { chat: slot }, patchSession: (_chat: string, patch: { currentModeId: string }) => { shown.push(patch.currentModeId); Object.assign(slot, patch); } };
  const bridge = { request: vi.fn(async (_message: object) => answer) };
  const context = vm.createContext({
    bridge, getStore: () => store, refuseRemoteSession: () => false, slotIdentities: () => [], bindStillOwnsSessionSlot: () => true,
    useWorkspaceStore: { getState: () => ({ chats: [{ id: "chat", lastModeId: "bypass", permissionMode: "danger" }] }) },
    agentModeForPermission: () => undefined, permissionModeChangesRef: { current: { begin: () => ({ owns: () => true, finish() {} }) } },
  });
  vm.runInContext(code, context);
  const { setMode, reconcilePermissionModeAtBind } = context as unknown as {
    setMode(chatId: string, modeId: string): Promise<void>;
    reconcilePermissionModeAtBind(...args: unknown[]): Promise<void>;
  };
  return { shown, bridge, setMode, opens: () => reconcilePermissionModeAtBind(bridge, () => store, {
    chatId: "chat", agentId: "claude", sessionId: "live", availableModes: [{ id: "default" }, { id: "bypass" }], currentModeId: "default" }) };
}

it("says that a person picked the mode", async () => {
  const { bridge, setMode } = window({ type: "AGENT_MODE_CHANGED", modeId: "bypass" });
  await setMode("chat", "bypass");
  expect(bridge.request.mock.calls[0]![0]).toMatchObject({ type: "AGENT_SET_MODE", modeId: "bypass", picked: true });
});

it("shows the mode it gets when a plan is approved that a device's message made", async () => {
  const { setMode, shown } = window({ type: "AGENT_MODE_CHANGED", modeId: "default" });
  await setMode("chat", "bypass");
  expect(shown).toEqual(["bypass", "default"]);
});

it("asks for the saved mode when it opens a chat, without calling that a pick, and shows the one it gets", async () => {
  const { bridge, opens, shown } = window({ type: "AGENT_MODE_CHANGED", modeId: "default" });
  await opens();
  expect(bridge.request.mock.calls[0]![0]).toMatchObject({ type: "AGENT_SET_MODE", modeId: "bypass" });
  expect(bridge.request.mock.calls[0]![0]).not.toHaveProperty("picked");
  expect(shown).toEqual(["bypass", "default"]);
});

it("keeps the saved mode when it gets that one", async () => {
  const { opens, shown } = window({ type: "AGENT_MODE_CHANGED", modeId: "bypass" });
  await opens();
  expect(shown).toEqual(["bypass"]);
});
