// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { remoteScopedId } from "@zeros/protocol/remote-host";
import { notifyRemoteRouter } from "../../../platform/bridge/remote-router";

const HOST = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", WS = "22222222-2222-4222-8222-222222222222", CHAT = "44444444-4444-4444-8444-444444444444", ORGANIZATION = "org";
const there = vi.hoisted(() => ({
  machines: [] as object[], organizationId: undefined as string | null | undefined, administered: new Map<string, object>(), content: null as object | null, agents: [] as object[], check: vi.fn(async () => {}), ask: vi.fn(), dispatch: vi.fn(),
}));
vi.mock("../../../platform/bridge/remote-host-bridge", () => ({ activeRemoteHostBridge: () => ({
  content: () => there.content, agents: there.check, host: () => ({ organizationId: there.organizationId }),
  agentLists: { subscribe: () => () => {}, view: () => ({ agents: there.agents }), refresh: async () => {} },
}) }));
vi.mock("../remote-workspaces-sync", () => ({ useRemoteMachines: () => there.machines }));
vi.mock("../offered-agents", () => ({ useRemoteAgents: (hostId: string | null) => hostId ? { agents: there.agents } : undefined }));
vi.mock("../../settings/machine-people-store", () => ({ useAdministeredMachines: () => there.administered }));
vi.mock("../../settings/settings-navigation", () => ({ requestMachineSettings: there.ask }));
vi.mock("../../../state/workspace-store", () => ({ useWorkspaceDispatch: () => there.dispatch }));

import { useMachinePage, useManagesAgents, useRemoteAgentSignIn } from "../use-machine-page";

const chatId = remoteScopedId({ hostId: HOST, workspaceId: WS }, CHAT);
const signedOut = { provider: "claude", unavailable: ["signed-out"] };
const turn = (done: string | null) => ({ live: { t: { chatId: CHAT, done } }, transcripts: {} });
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  Object.assign(there, { machines: [{ hostId: HOST, organizationId: null }], administered: new Map(), content: turn("failed"), agents: [signedOut] });
});
function hook<T>(use: () => T) {
  let value!: T;
  const Probe = () => { value = use(); return null; }, root = createRoot(document.createElement("div")), draw = () => act(() => root.render(createElement(Probe)));
  onTestFinished(() => act(() => root.unmount()));
  draw();
  return { now: () => value, draw };
}

it.each<[string, object[], string[], boolean]>([
  ["their own computer", [{ hostId: HOST, organizationId: null }], [], true],
  ["an organization's they administer", [{ hostId: HOST, organizationId: ORGANIZATION }], [HOST], true],
  ["an organization's they only use", [{ hostId: HOST, organizationId: ORGANIZATION }], [], false],
  ["one nobody named an owner of yet", [{ hostId: HOST }], [], false],
  ["one this Mac doesn't have", [], [HOST], false],
])("opens the page of %s: %#", (_, machines, administered, opens) => {
  Object.assign(there, { machines, administered: new Map(administered.map(id => [id, {}])) });
  const open = hook(() => useMachinePage(HOST, true, "codex")).now();
  expect(!!open).toBe(opens);
  open?.();
  expect(there.ask.mock.calls).toEqual(opens ? [[HOST, "codex"]] : []);
  expect(there.dispatch.mock.calls).toEqual(opens ? [[{ type: "SET_ACTIVE_PAGE", page: "settings" }]] : []);
});

it.each<[string, string | null | undefined, string[], boolean]>([
  ["their own computer", null, [], true],
  ["one that belongs to nobody at Zeros", undefined, [], true],
  ["an organization's they administer", ORGANIZATION, [HOST], true],
  ["an organization's they only use", ORGANIZATION, [], false],
])("knows who may sign agents in on %s", (_, organizationId, administered, manages) => {
  Object.assign(there, { organizationId, administered: new Map(administered.map(id => [id, {}])) });
  expect(hook(() => useManagesAgents(HOST, true)).now()).toBe(manages);
});

it("offers to sign in once a turn failed and the computer says that agent isn't signed in", () => {
  there.content = turn(null);
  const { now } = hook(() => useRemoteAgentSignIn(chatId, "claude", true));
  expect(now()).toBeUndefined();
  expect(there.check).not.toHaveBeenCalled();
  there.content = turn("failed");
  act(() => notifyRemoteRouter({ type: "DB_CHANGED" }));
  expect(there.check).toHaveBeenCalledExactlyOnceWith(HOST, { refresh: true });
  now()!();
  expect(there.ask).toHaveBeenCalledExactlyOnceWith(HOST, "claude");
});

it.each<[string, object, string | undefined, string]>([
  ["it failed for another reason", { agents: [{ provider: "claude", unavailable: [] }] }, chatId, "claude"],
  ["another agent is signed out", {}, chatId, "codex"],
  ["the person stopped it", { content: turn("cancelled") }, chatId, "claude"],
  ["the page isn't theirs to open", { machines: [{ hostId: HOST, organizationId: ORGANIZATION }] }, chatId, "claude"],
  ["the chat is on this Mac", {}, CHAT, "claude"],
])("doesn't when %s", (_, change, chat, agent) => {
  Object.assign(there, change);
  expect(hook(() => useRemoteAgentSignIn(chat, agent, true)).now()).toBeUndefined();
});
