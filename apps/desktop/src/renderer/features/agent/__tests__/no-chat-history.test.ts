// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { remoteScopedId, remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { cloudWorkspaceKey } from "../../../platform/bridge/cloud-workspace-key";

const there = vi.hoisted(() => ({ view: undefined as object | undefined, listeners: new Set<() => void>() }));
vi.mock("../../../platform/bridge/remote-host-bridge", () => {
  const bridge = { queues: { view: () => there.view, subscribe: (_chat: string, listener: () => void) => { there.listeners.add(listener); return () => there.listeners.delete(listener); } } };
  return { activeRemoteHostBridge: () => bridge };
});
vi.mock("../../../platform/bridge/remote-router", () => ({ onRemoteRouterChange: () => () => {} }));
import { newRemoteChat } from "../../../state/remote-new-chats";
import { NoChatHistory } from "../no-chat-history";

const target = { hostId: "33333333-3333-4333-8333-333333333333", workspaceId: "44444444-4444-4444-8444-444444444444" };
const REMOTE = { id: remoteScopedId(target, "55555555-5555-4555-8555-555555555555"), folder: remoteWorkspaceKey(target) };
const LOCAL = { id: "chat", folder: "/work/web" }, CLOUD = { id: "chat", folder: cloudWorkspaceKey({ organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: target.workspaceId }) };
const message = { operationId: "op", text: "Add tests" };
beforeEach(() => { vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); there.view = undefined; there.listeners.clear(); });

async function show(chat: typeof LOCAL, waits = false) {
  const parent = document.createElement("div"), root = createRoot(parent);
  onTestFinished(() => act(() => root.unmount()));
  const draw = (active = true) => act(async () => root.render(createElement(NoChatHistory, { chat, waits, active })));
  await draw();
  return { draw, says: () => parent.textContent, now: (view: object) => act(async () => { there.view = view; for (const listener of [...there.listeners]) listener(); }) };
}

it.each([["Local", LOCAL], ["Cloud", CLOUD]])("says that a %s chat is empty only while no message of it waits", async (_, chat) => {
  expect((await show(chat)).says()).toBe("No chat history.");
  expect((await show(chat, true)).says()).toBe("");
  expect(there.listeners.size).toBe(0);
});

it("says it on another computer only once it is known that nothing waits or came back", async () => {
  const { says, now, draw } = await show(REMOTE);
  expect(says()).toBe("");
  await now({ messages: [message], failed: [] });
  expect(says()).toBe("");
  await now({ messages: [], failed: [message] });
  expect(says()).toBe("");
  await now({ messages: [], failed: [] });
  expect(says()).toBe("No chat history.");
  // Hidden, it reads nothing and stays as it was.
  there.view = undefined;
  await draw(false);
  expect([says(), there.listeners.size]).toEqual(["No chat history.", 0]);
});

it("says nothing else than before for a new chat that its computer doesn't have yet", async () => {
  const chat = newRemoteChat(remoteWorkspaceKey(target));
  expect((await show(chat)).says()).toBe("No chat history.");
  expect(there.listeners.size).toBe(0);
});
