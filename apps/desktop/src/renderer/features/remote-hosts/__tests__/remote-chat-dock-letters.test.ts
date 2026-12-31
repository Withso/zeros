// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Editor } from "@tiptap/react";
import { expect, it, onTestFinished, vi } from "vitest";
import { remoteScopedId, remoteWorkspaceKey } from "@zeros/protocol/remote-host";

const h = vi.hoisted(() => {
  const asked: string[] = [];
  return { bridge: null as unknown, asked, ask: (name: string) => async (...args: unknown[]) => { asked.push(`${name} ${JSON.stringify(args)}`); return []; } };
});
vi.mock("../../../platform/bridge/remote-host-bridge", () => ({ activeRemoteHostBridge: () => h.bridge }));
vi.mock("../../../platform/bridge/remote-router", () => ({ remoteRouter: () => null, onRemoteRouterChange: () => () => {} }));
vi.mock("../remote-approvals", () => ({ RemoteApprovals: () => null, useAskedPlan: () => null, useRemoteAsk: () => ({ prompt: null }) }));
vi.mock("../handout-approval", () => ({ useHandoutAsks: () => false }));
vi.mock("../../../platform/skill-catalog", async original => ({ ...await original<object>(), fetchSkillCatalog: h.ask("skills"), loadSkillCatalog: h.ask("skills") }));
vi.mock("../../../platform/runtime", async original => ({ ...await original<object>(), nativeInvoke: h.ask("native") }));
vi.mock("../../../platform/bridge/active-bridge", async original => ({ ...await original<object>(), getActiveBridge: () => ({ request: h.ask("engine") }) }));
import { RemoteChatDrafts, type RemoteDraftAction } from "../../../platform/bridge/remote-chat-drafts";
import { useWorkspaceStore } from "../../../state/workspace-store";
import { RemoteChatDock } from "../remote-chat-dock";

const HOST = "33333333-3333-4333-8333-333333333333", WORKSPACE = "44444444-4444-4444-8444-444444444444", CHAT = "55555555-5555-4555-8555-555555555555";

it("asks this Mac for nothing while somebody writes to another computer, and keeps the draft out of the settings", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Object.assign(Element.prototype, { scrollIntoView() {} });
  const target = { hostId: HOST, workspaceId: WORKSPACE }, id = remoteScopedId(target, CHAT), kept: [string, RemoteDraftAction][] = [];
  const drafts = new RemoteChatDrafts(async (chatKey, action) => { kept.push([chatKey, action]); return { text: null }; });
  h.bridge = {
    takesFiles: () => false, readTakesFiles: async () => false, host: () => ({ name: "studio", grant: { repositories: {} } }), connected: () => true, rows: { subscribe: () => () => {}, view: () => [] },
    queues: { drafts, subscribe: () => () => {}, view: () => undefined, choice: () => undefined }, chatAgents: { subscribe: () => () => {}, view: () => undefined }, agentLists: { subscribe: () => () => {}, view: () => undefined, refresh: async () => {} },
  };
  const before = JSON.stringify(useWorkspaceStore.getState().chatComposerDrafts), saved = vi.spyOn(Storage.prototype, "setItem");
  const parent = document.body.appendChild(document.createElement("div")), root = createRoot(parent);
  onTestFinished(() => { act(() => root.unmount()); parent.remove(); saved.mockRestore(); });
  await act(async () => root.render(createElement(RemoteChatDock, { surfaceActive: true, chat: { id, folder: remoteWorkspaceKey(target), agentId: "claude", title: "Menu" } as never })));
  const { editor } = parent.querySelector("[role=textbox]") as unknown as { editor: Editor };
  for (const text of ["/", "fix ", "@", "src ", "#", "12"]) await act(async () => { editor.commands.insertContent({ type: "text", text }); await new Promise(resolve => setTimeout(resolve, 20)); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 600)); });
  expect(h.asked).toEqual([]);
  expect(document.querySelector("[role=listbox]")).toBeNull();
  // Only main has it, which keeps it sealed.
  expect([kept[0], kept.at(-1)]).toEqual([[id, { do: "draft" }], [id, { do: "keep-draft", text: "/fix @src #12" }]]);
  expect(JSON.stringify(useWorkspaceStore.getState().chatComposerDrafts)).toBe(before);
  expect(saved.mock.calls.filter(([, value]) => value.includes("/fix"))).toEqual([]);
});

it("shows what was left in the box when the app was quit, in front of what was typed since", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const target = { hostId: HOST, workspaceId: WORKSPACE }, id = remoteScopedId(target, CHAT);
  let answer: (text: string) => void = () => {};
  const drafts = new RemoteChatDrafts((_chatKey, action) => action.do === "draft" ? new Promise(resolve => { answer = text => resolve({ text }); }) : Promise.resolve({ text: null }));
  h.bridge = {
    takesFiles: () => false, readTakesFiles: async () => false, host: () => ({ name: "studio", grant: { repositories: {} } }), connected: () => true, rows: { subscribe: () => () => {}, view: () => [] },
    queues: { drafts, subscribe: () => () => {}, view: () => undefined, choice: () => undefined }, chatAgents: { subscribe: () => () => {}, view: () => undefined }, agentLists: { subscribe: () => () => {}, view: () => undefined, refresh: async () => {} },
  };
  const parent = document.body.appendChild(document.createElement("div")), root = createRoot(parent);
  onTestFinished(() => { act(() => root.unmount()); parent.remove(); });
  await act(async () => root.render(createElement(RemoteChatDock, { surfaceActive: true, chat: { id, folder: remoteWorkspaceKey(target), agentId: "claude", title: "Menu" } as never })));
  const box = () => parent.querySelector("[role=textbox]") as unknown as { editor: Editor }, shown = () => box().editor.getText({ blockSeparator: "\n" });
  await act(async () => { box().editor.commands.insertContent({ type: "text", text: "And the tests" }); });
  await act(async () => answer("Fix the menu"));
  expect([shown(), drafts.get(id)?.text]).toEqual(["Fix the menu\n\nAnd the tests", "Fix the menu\n\nAnd the tests"]);
});
