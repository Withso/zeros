// @vitest-environment jsdom
import { act, cloneElement, createElement, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import { agentHandoverOver } from "@zeros/protocol/agent-handover-result";
import { remoteScopedId, remoteWorkspaceKey } from "@zeros/protocol/remote-host";

const h = vi.hoisted(() => ({ bridge: null as unknown, listeners: new Set<() => void>(), machines: [] as object[], settings: vi.fn() }));
vi.mock("../../../platform/bridge/remote-host-bridge", () => ({ activeRemoteHostBridge: () => h.bridge }));
vi.mock("../../../platform/bridge/remote-router", () => ({ onRemoteRouterChange: (listener: () => void) => { h.listeners.add(listener); return () => h.listeners.delete(listener); } }));
vi.mock("../remote-approvals", () => ({ RemoteApprovals: () => null, useAskedPlan: () => null, useRemoteAsk: () => ({ prompt: null }) }));
vi.mock("../remote-workspaces-sync", async original => ({ ...await original<object>(), useRemoteMachines: () => h.machines }));
vi.mock("../../settings/settings-navigation", async original => ({ ...await original<object>(), requestMachineSettings: h.settings }));
vi.mock("../handout-approval", () => ({ useHandoutAsks: () => false }));
vi.mock("../../../platform/team-sharing-state", async original => ({ ...await original<object>(), useMyUserId: () => "acct_me" }));
vi.mock("../../../shared/ui/primitives/tooltip", async original => ({ ...await original<object>(),
  Tooltip: ({ label, children }: { label?: string; children: ReactElement }) => label ? cloneElement(children, { "data-reason": label } as object) : children }));
import { noSpaceOn } from "../../../platform/bridge/remote-unavailable";
import { RemoteChatDrafts } from "../../../platform/bridge/remote-chat-drafts";
import { newRemoteChat } from "../../../state/remote-new-chats";
import { RemoteChatDock } from "../remote-chat-dock";

const HOST = "33333333-3333-4333-8333-333333333333", WORKSPACE = "44444444-4444-4444-8444-444444444444", CHAT = "55555555-5555-4555-8555-555555555555";

it("puts one line in place of the message box for somebody who may run no agent there, at once and back again", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const target = { hostId: HOST, workspaceId: WORKSPACE }, chatId = remoteScopedId(target, CHAT);
  const waiting = { messages: [{ operationId: "op-1", text: "Add tests", state: "unsent" }, { operationId: "op-2", text: agentHandoverOver([{ sessionId: chatId, ended: "completed" }]), sender: { controllerId: "phone", name: "Priya" }, state: "waiting" }], failed: [], paused: null, pausedHere: false, turnId: null };
  let rights = ["read", "run-agent"];
  h.bridge = {
    takesFiles: () => false, readTakesFiles: async () => false, host: () => ({ name: "studio", grant: { repositories: { web: rights } } }), connected: () => true,
    rows: { subscribe: () => () => {}, view: () => [{ ...target, repository: { repositoryId: "web", name: "web" } }] },
    queues: { drafts: new RemoteChatDrafts(async () => ({ text: null })), subscribe: () => () => {}, view: () => waiting },
    chatAgents: { subscribe: () => () => {}, view: () => undefined }, agentLists: { subscribe: () => () => {}, view: () => undefined, refresh: async () => {} },
  };
  const parent = document.body.appendChild(document.createElement("div")), root = createRoot(parent);
  onTestFinished(() => { act(() => root.unmount()); parent.remove(); });
  await act(async () => root.render(createElement(RemoteChatDock, { surfaceActive: true, chat: { id: chatId, folder: remoteWorkspaceKey(target), agentId: "claude", title: "Menu" } as never })));
  const box = () => document.querySelector("[role=textbox][aria-label=Message]"), line = () => document.querySelector("[data-remote-no-agents]")?.textContent, buttons = () => [...document.querySelectorAll("button")].map(button => button.getAttribute("aria-label")).filter(Boolean).join();
  const change = async (next: string[]) => { rights = next; await act(async () => { for (const listener of [...h.listeners]) listener(); }); };
  // On somebody's own Mac these two rights are all there is.
  expect([!!box(), line()]).toEqual([true, undefined]);
  await change(["read", "edit", "terminal"]);
  expect([box(), line()]).toEqual([null, "You can’t run agents on studio."]);
  // What waits stays, to be read, copied or taken back. What that computer tells its own agent has a short name.
  expect(parent.textContent).toContain("Add tests");
  expect([parent.textContent!.includes("Chat finished"), parent.textContent!.includes("[Zeros]")]).toEqual([true, false]);
  expect(buttons()).not.toMatch(/edit/i);
  await change(["read", "edit", "terminal", "run-agent"]);
  expect([!!box(), line()]).toEqual([true, undefined]);
});

it.each<[string | null, string]>([
  [null, "Sign in an agent on studio first."], ["org", "No agent is ready on studio. Ask its administrator."],
])("says at Send what lets a new chat start where no agent is ready: organization %s", async (organizationId, reason) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const target = { hostId: HOST, workspaceId: WORKSPACE }, chat = newRemoteChat(remoteWorkspaceKey(target));
  const list = { agents: [{ provider: "claude", allowed: true, runtime: { source: "installed", version: "1.0.0", supported: true }, signIn: "signed-out", unavailable: [] }], checkedAt: 1 };
  let answered = false;
  h.bridge = {
    takesFiles: () => false, readTakesFiles: async () => false, host: () => ({ name: "studio", organizationId, grant: { repositories: {} } }), connected: () => true, rows: { subscribe: () => () => {}, view: () => [] },
    queues: { drafts: new RemoteChatDrafts(async () => ({ text: null })), subscribe: () => () => {}, view: () => undefined }, chatAgents: { subscribe: () => () => {}, view: () => undefined }, agentLists: { subscribe: () => () => {}, view: () => list, answered: () => answered, refresh: async () => {} },
  };
  const parent = document.body.appendChild(document.createElement("div")), root = createRoot(parent);
  onTestFinished(() => { act(() => root.unmount()); parent.remove(); });
  const draw = () => act(async () => root.render(createElement(RemoteChatDock, { surfaceActive: true, chat: { ...chat } })));
  await draw();
  const send = parent.querySelector("[aria-label='Send message']")!;
  // From before the app's start: somebody may have signed in there since.
  expect([send.getAttribute("data-reason"), send.hasAttribute("disabled")]).toEqual(["Send message", true]);
  answered = true;
  await draw();
  expect([send.getAttribute("data-reason"), send.getAttribute("aria-disabled")]).toEqual([reason, "true"]);
});

it("asks for the agents again when a new chat comes to the front and when somebody comes back to the window, and not for a chat that has its agent", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const target = { hostId: HOST, workspaceId: WORKSPACE }, fresh = newRemoteChat(remoteWorkspaceKey(target)), refresh = vi.fn(async () => {}), empty = { messages: [], failed: [], paused: null, pausedHere: false, turnId: null };
  h.bridge = {
    takesFiles: () => false, readTakesFiles: async () => false, host: () => ({ name: "studio", grant: { repositories: {} } }), connected: () => true, rows: { subscribe: () => () => {}, view: () => [] },
    queues: { drafts: new RemoteChatDrafts(async () => ({ text: null })), subscribe: () => () => {}, view: () => empty, choice: () => undefined }, agentLists: { subscribe: () => () => {}, view: () => undefined, answered: () => true, refresh },
  };
  const parent = document.body.appendChild(document.createElement("div")), root = createRoot(parent);
  onTestFinished(() => { act(() => root.unmount()); parent.remove(); });
  const asked = async (chat: object, surfaceActive: boolean) => {
    await act(async () => root.render(createElement(RemoteChatDock, { surfaceActive, chat: chat as never })));
    refresh.mockClear();
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    return refresh.mock.calls;
  };
  expect(await asked(fresh, false)).toEqual([]);
  await act(async () => root.render(createElement(RemoteChatDock, { surfaceActive: true, chat: fresh as never })));
  expect(refresh.mock.calls).toEqual([[HOST]]);
  expect(await asked(fresh, true)).toEqual([[HOST]]);
  expect(await asked({ id: remoteScopedId(target, CHAT), folder: remoteWorkspaceKey(target), agentId: "claude", title: "Menu" }, true)).toEqual([]);
});

it("lets a person take back what they sent from another device, and nothing of somebody else", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const target = { hostId: HOST, workspaceId: WORKSPACE }, chatId = remoteScopedId(target, CHAT), act_ = vi.fn(async () => {});
  const from = (accountId: string, name: string, operationId: string) => ({ operationId, text: `From ${name}`, cut: false, state: "waiting", sender: { accountId, controllerId: name, operationId, name } });
  const waiting = { messages: [from("acct_me", "my other Mac", "op-1"), from("acct_her", "Priya", "op-2")], failed: [], paused: null, pausedHere: false, turnId: null };
  h.bridge = {
    takesFiles: () => false, readTakesFiles: async () => false, host: () => ({ name: "studio", grant: { repositories: { web: ["read", "run-agent"] } } }), connected: () => true, rows: { subscribe: () => () => {}, view: () => [] },
    queues: { drafts: new RemoteChatDrafts(async () => ({ text: null })), subscribe: () => () => {}, view: () => waiting, act: act_ }, chatAgents: { subscribe: () => () => {}, view: () => undefined }, agentLists: { subscribe: () => () => {}, view: () => undefined, refresh: async () => {} },
  };
  const parent = document.body.appendChild(document.createElement("div")), root = createRoot(parent);
  onTestFinished(() => { act(() => root.unmount()); parent.remove(); });
  await act(async () => root.render(createElement(RemoteChatDock, { surfaceActive: true, chat: { id: chatId, folder: remoteWorkspaceKey(target), agentId: "claude", title: "Menu" } as never })));
  const remove = [...document.querySelectorAll<HTMLButtonElement>("button")].filter(button => /delete|remove/i.test(button.getAttribute("aria-label") ?? ""));
  expect(remove).toHaveLength(1);
  await act(async () => remove[0]!.click());
  expect(act_).toHaveBeenCalledExactlyOnceWith(chatId, { do: "cancel", operationId: "op-1" });
});

it("goes through a computer's modes in the order of this Mac, without the one that the chat's model lacks", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const target = { hostId: HOST, workspaceId: WORKSPACE }, listeners = new Set<() => void>(), saved: unknown[] = [];
  const permissionModes = [["default", "Manual"], ["plan", "Plan"], ["accept-edits", "Accept Edits"], ["auto", "Auto"], ["bypass", "Bypass"]].map(([id, name]) => ({ id, name }));
  const list = { agents: [{ provider: "claude", allowed: true, runtime: { source: "installed", version: "1.0.0", supported: true }, signIn: "signed-in", unavailable: [], models: [{ id: "claude-haiku-4-5", name: "Claude Haiku 4.5" }], permissionModes }], checkedAt: 1 };
  let queue = { messages: [], failed: [], paused: null, pausedHere: false, turnId: null, choice: { modeId: "auto", modelId: "claude-haiku-4-5" } };
  h.bridge = {
    takesFiles: () => false, readTakesFiles: async () => false, host: () => ({ name: "studio", grant: { repositories: { web: ["read", "edit", "terminal", "run-agent"] } } }), connected: () => true,
    rows: { subscribe: () => () => {}, view: () => [{ ...target, repository: { repositoryId: "web", name: "web" } }] },
    queues: { drafts: new RemoteChatDrafts(async () => ({ text: null })), subscribe: (_chat: string, listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); }, view: () => queue,
      choose: async (_chat: string, change: object) => { saved.push(change); queue = { ...queue, choice: { ...queue.choice, ...change } }; for (const listener of [...listeners]) listener(); } },
    chatAgents: { subscribe: () => () => {}, view: () => undefined }, agentLists: { subscribe: () => () => {}, view: () => list, answered: () => true, refresh: async () => {} },
  };
  const parent = document.body.appendChild(document.createElement("div")), root = createRoot(parent);
  onTestFinished(() => { act(() => root.unmount()); parent.remove(); });
  await act(async () => root.render(createElement(RemoteChatDock, { surfaceActive: true, chat: { id: remoteScopedId(target, CHAT), folder: remoteWorkspaceKey(target), agentId: "claude", title: "Menu" } as never })));
  const button = () => [...document.querySelectorAll<HTMLButtonElement>("button")].find(element => element.getAttribute("aria-label")?.startsWith("Permission mode: "))!;
  const mode = () => button().getAttribute("aria-label")!.slice(17), seen = [mode()];
  // Saved as Auto: shown as what Haiku makes of it, and saved as nothing else until it's pressed.
  expect([seen, saved]).toEqual([["Accept Edits"], []]);
  for (let n = 0; n < 4; n++) { await act(async () => button().click()); seen.push(mode()); }
  expect([seen, saved]).toEqual([["Accept Edits", "Plan", "Bypass", "Manual", "Accept Edits"], ["plan", "bypass", "default", "accept-edits"].map(modeId => ({ modeId }))]);
});

it.each<[string, object, string | null, boolean]>([
  ["a missing sign-in", { signIn: "signed-out", unavailable: ["signed-out"] }, null, true],
  ["one on a colleague's computer", { signIn: "signed-out", unavailable: ["signed-out"] }, "org", false],
  ["a program that comes", { runtime: null, unavailable: ["not-installed"], coming: {} }, null, false],
  ["one that somebody cancelled", { runtime: null, unavailable: ["not-installed"], coming: { failed: "cancelled" } }, null, true],
])("leads from a message that waits to the agent's row in Settings: %s", async (_, change, organizationId, leads) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  h.machines = [{ hostId: HOST, name: "studio", organizationId, connected: true }];
  h.settings.mockClear();
  const target = { hostId: HOST, workspaceId: WORKSPACE }, chatId = remoteScopedId(target, CHAT);
  let view: object = { messages: [{ operationId: "op-1", text: "Add tests", state: "waiting" }], failed: [], paused: null, pausedHere: false, turnId: null, choice: { modeId: null, modelId: null } };
  const list = { agents: [{ provider: "claude", allowed: true, runtime: { source: "installed", version: "1.0.0", supported: true }, signIn: "signed-in", unavailable: [], ...change }], checkedAt: 1 };
  h.bridge = {
    takesFiles: () => false, readTakesFiles: async () => false, host: () => ({ name: "studio", organizationId, grant: { repositories: { web: ["read", "run-agent"] } } }), connected: () => true,
    rows: { subscribe: () => () => {}, view: () => [{ ...target, repository: { repositoryId: "web", name: "web" } }] },
    queues: { drafts: new RemoteChatDrafts(async () => ({ text: null })), subscribe: () => () => {}, view: () => view }, agentLists: { subscribe: () => () => {}, view: () => list, answered: () => true, refresh: async () => {} },
  };
  const parent = document.body.appendChild(document.createElement("div")), root = createRoot(parent);
  onTestFinished(() => { act(() => root.unmount()); parent.remove(); h.machines = []; });
  const draw = () => act(async () => root.render(createElement(RemoteChatDock, { surfaceActive: true, chat: { id: chatId, folder: remoteWorkspaceKey(target), agentId: "claude", title: "Menu" } as never })));
  const open = () => [...parent.querySelectorAll("button")].find(button => button.textContent === "Open Settings");
  await draw();
  expect(!!open()).toBe(leads);
  await act(async () => open()?.click());
  expect(h.settings.mock.calls).toEqual(leads ? [[HOST, "claude"]] : []);
  // While it waits for something else, its agent isn't what somebody has to look after.
  view = { ...view, waitsForOthers: true };
  await draw();
  expect(open()).toBeUndefined();
});

const OUT = { signIn: "signed-out", unavailable: ["signed-out"] }, GENERIC = "That didn’t work. Try again.";
it.each<[string, { agent?: string; row?: object; problem?: string; organizationId?: string; choice?: object }, string, "Open Settings" | "Retry"]>([
  ["Claude isn't signed in", { row: OUT, problem: "agent-unavailable" }, "Sign Claude in on studio first.", "Open Settings"],
  ["Codex isn't", { agent: "codex", row: OUT, problem: "agent-unavailable" }, "Sign Codex in on studio first.", "Open Settings"],
  ["OpenCode isn't", { agent: "opencode", row: OUT, problem: "agent-unavailable" }, "Sign OpenCode in on studio first.", "Open Settings"],
  ["nobody knows its model yet", { row: OUT, problem: "agent-unavailable", choice: undefined }, "Sign Claude in on studio first.", "Open Settings"],
  // The app was started again since, and only the message was kept.
  ["nobody knows why any more", { row: OUT }, "Sign Claude in on studio first.", "Open Settings"],
  ["it isn't theirs to sign in", { row: OUT, problem: "agent-unavailable", organizationId: "org" }, "Sign Claude in on studio first.", "Retry"],
  ["it was signed in meanwhile", { problem: "agent-unavailable" }, GENERIC, "Retry"],
  ["something else was in its way", { row: OUT, problem: "no-space" }, noSpaceOn("studio"), "Retry"],
])("says what a message that came back needs: %s", async (_, { agent: provider = "claude", row = {}, problem, organizationId = null, ...change }, words, offers) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  h.machines = [{ hostId: HOST, name: "studio", organizationId, connected: true }];
  h.settings.mockClear();
  const target = { hostId: HOST, workspaceId: WORKSPACE }, chatId = remoteScopedId(target, CHAT), refresh = vi.fn(async () => {}), act_ = vi.fn(async () => {});
  const view = { messages: [], failed: [{ operationId: "op-1", text: "Then add the currency column." }], ...(problem && { problem }), paused: null, pausedHere: false, turnId: null, choice: { modeId: null, modelId: null }, ...change };
  const list = { agents: [{ provider, allowed: true, runtime: { source: "installed", version: "1.0.0", supported: true }, signIn: "signed-in", unavailable: [], ...row }], checkedAt: 1 };
  h.bridge = {
    takesFiles: () => false, readTakesFiles: async () => false, host: () => ({ name: "studio", organizationId, grant: { repositories: { web: ["read", "run-agent"] } } }), connected: () => true,
    rows: { subscribe: () => () => {}, view: () => [{ ...target, repository: { repositoryId: "web", name: "web" } }] },
    queues: { drafts: new RemoteChatDrafts(async () => ({ text: null })), subscribe: () => () => {}, view: () => view, choice: () => undefined, act: act_ }, agentLists: { subscribe: () => () => {}, view: () => list, answered: () => true, refresh },
  };
  const parent = document.body.appendChild(document.createElement("div")), root = createRoot(parent);
  onTestFinished(() => { act(() => root.unmount()); parent.remove(); h.machines = []; });
  await act(async () => root.render(createElement(RemoteChatDock, { surfaceActive: true, chat: { id: chatId, folder: remoteWorkspaceKey(target), agentId: provider, title: "Menu" } as never })));
  const card = parent.querySelector("[data-turn-failure-card]")!, buttons = [...card.querySelectorAll("button")].map(button => button.getAttribute("aria-label") ?? button.textContent);
  expect(card.querySelector("[role=status]")?.textContent).toBe(words);
  expect(card.textContent).toContain("Then add the currency column.");
  expect(buttons.slice(1)).toEqual(["Copy", "Edit", "Remove", offers]);
  await act(async () => ([...card.querySelectorAll("button")].at(-1)!).click());
  expect([h.settings.mock.calls, act_.mock.calls.length > 0]).toEqual(offers === "Retry" ? [[], true] : [[[HOST, provider]], false]);
  // Its list can be from before somebody signed it in or out.
  expect(refresh.mock.calls.length > 0).toBe(problem !== "no-space");
});
