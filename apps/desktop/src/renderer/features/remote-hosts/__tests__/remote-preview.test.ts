// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { remoteScopedId, remoteWorkspaceKey } from "@zeros/protocol/remote-host";

const h = vi.hoisted(() => ({ bridge: null as unknown, listeners: new Set<(frame?: object) => void>() }));
vi.mock("../../../platform/bridge/remote-host-bridge", () => ({ activeRemoteHostBridge: () => h.bridge }));
vi.mock("../../../platform/bridge/remote-router", () => ({ onRemoteRouterChange: (listener: () => void) => { h.listeners.add(listener); return () => h.listeners.delete(listener); } }));

import { useRemotePreview } from "../remote-preview";

const target = { hostId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", workspaceId: "22222222-2222-4222-8222-222222222222" }, KEY = remoteWorkspaceKey(target);
const id = (n: number) => `44444444-4444-4444-8444-${String(n).padStart(12, "0")}`;
const chat = (n: number, title: string | null, updatedAt: number) => ({ key: remoteScopedId(target, id(n)), chatId: id(n), title, agentId: "claude", updatedAt });
const said = (text: string) => ({ id: text, kind: "text", role: "agent", text, createdAt: 1 });

/** What that computer, and this device, know. */
let there: { connected: boolean; revision: number; chats: ReturnType<typeof chat>[]; said: Record<string, string>; saved: ReturnType<typeof chat>[]; begins: ReturnType<typeof chat>[]; fails: boolean; wait: Promise<void> | null };
const read = vi.fn();
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  read.mockClear();
  there = { connected: true, revision: 1, chats: [chat(1, "Fix login", 10), chat(2, "Write tests", 20)], said: { [id(1)]: "Older", [id(2)]: "All tests pass." }, saved: [], begins: [], fails: false, wait: null };
  h.bridge = {
    accessKey: () => JSON.stringify([there.revision, there.connected]), connected: () => there.connected,
    content: () => ({ workspaces: { [target.workspaceId]: { chats: there.begins } } }),
    rows: { view: () => [{ key: KEY, saved: there.saved }], subscribe: () => () => {} },
    chats: async () => { read("chats"); if (there.fails) throw new Error("gone"); return there.chats; },
    panelHost: () => ({ latest: async (chatId: string) => { read(chatId); const now = said(there.said[chatId]!); await there.wait; return { messages: [now] }; } }),
    savedMessages: async (key: string) => { read(`saved ${key}`); return [said("Kept here.")]; },
  };
});

function show(key: string | null = KEY) {
  const root = createRoot(document.createElement("div"));
  let seen: ReturnType<typeof useRemotePreview>;
  const View = ({ of }: { of: string | null }) => { seen = useRemotePreview(of); return null; };
  const render = (of = key) => act(async () => root.render(createElement(View, { of })));
  onTestFinished(() => act(() => root.unmount()));
  return {
    render, get now() { return [seen.chat?.title ?? null, seen.messages.map(message => "text" in message && message.text).join()]; },
    happened: (frame?: object) => act(async () => { for (const listener of [...h.listeners]) listener(frame); }),
    close: () => act(() => root.unmount()),
  };
}

it("shows the newest chat there and the last of what was said, and what comes while it is open", async () => {
  const card = show();
  await card.render();
  expect(card.now).toEqual(["Write tests", "All tests pass."]);
  there.said[id(1)] = "Login works.";
  there.chats = [chat(1, "Fix login", 30), there.chats[1]!];
  await card.happened({ type: "DB_CHANGED", kinds: ["messages"], workspaceId: "remote://another", chatIds: [] });
  expect(card.now).toEqual(["Write tests", "All tests pass."]);
  await card.happened({ type: "DB_CHANGED", kinds: ["messages"], workspaceId: KEY, chatIds: [] });
  expect(card.now).toEqual(["Fix login", "Login works."]);
});

it("asks nothing for any other workspace, and nothing more once it is closed", async () => {
  const card = show(null);
  await card.render();
  expect([card.now, read.mock.calls, h.listeners.size]).toEqual([[null, ""], [], 0]);
  await card.render(KEY);
  const asked = read.mock.calls.length;
  await card.close();
  await card.happened({ type: "DB_CHANGED", kinds: ["messages"], workspaceId: KEY });
  expect([asked, read.mock.calls.length, h.listeners.size]).toEqual([2, 2, 0]);
});

it("reads once for all that happens during a read, and then the newest state", async () => {
  let go!: () => void;
  there.wait = new Promise(resolve => { go = resolve; });
  const card = show(), moved = { type: "DB_CHANGED", kinds: ["messages"], workspaceId: KEY };
  await card.render();
  there.said[id(2)] = "Newer.";
  await card.happened(moved);
  await card.happened(moved);
  expect(read.mock.calls.map(([what]) => what)).toEqual(["chats", id(2)]);
  await act(async () => { there.wait = null; go(); });
  expect(read).toHaveBeenCalledTimes(4);
  expect(card.now).toEqual(["Write tests", "Newer."]);
});

it("has the title the connection began with before the computer answers", async () => {
  there.begins = [chat(2, "Write tests", 20)];
  there.fails = true;
  const card = show();
  await card.render();
  expect(card.now).toEqual(["Write tests", ""]);
});

it("shows what this device kept while the computer is away, and asks that computer nothing", async () => {
  there.connected = false;
  there.saved = [chat(1, "Fix login", 10)];
  const card = show();
  await card.render();
  expect(card.now).toEqual(["Fix login", "Kept here."]);
  expect(read.mock.calls).toEqual([[`saved ${there.saved[0]!.key}`]]);
});

it("drops what it read at once when this person's access there changes", async () => {
  const card = show();
  await card.render();
  Object.assign(there, { revision: 2, fails: true, chats: [] });
  await card.happened();
  expect(card.now).toEqual([null, ""]);
});
