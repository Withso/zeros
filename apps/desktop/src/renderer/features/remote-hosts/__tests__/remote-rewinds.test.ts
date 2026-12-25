// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type { AgentMessage } from "@zeros/protocol/agent-messages";
import { remoteScopedId } from "@zeros/protocol/remote-host";
import type { RewindRights } from "../../../platform/bridge/remote-rewinds";
import { rewindableMessages, useRemoteRewinds } from "../remote-rewinds";

const h = vi.hoisted(() => ({ connected: true, rights: vi.fn(), listeners: new Set<() => void>() }));
const bridge = { connected: () => h.connected, rewindRights: h.rights };
vi.mock("../../../platform/bridge/remote-host-bridge", () => ({ activeRemoteHostBridge: () => bridge }));
vi.mock("../../../platform/bridge/remote-router", () => ({ onRemoteRouterChange: (listener: () => void) => { h.listeners.add(listener); return () => h.listeners.delete(listener); } }));

const ME = "me-account", MINE: RewindRights = { accountId: ME, deviceId: "this-mac", owner: false };
const by = (accountId: string | null, controllerId = "a-device") => ({ sender: { accountId, controllerId, operationId: "o", name: null } });
const ask = (id: string, more: object = by(ME)) => ({ id, kind: "text", role: "user", text: id, createdAt: 1, ...more }) as AgentMessage;
const answer = (id: string) => ({ id, kind: "text", role: "agent", text: id, createdAt: 1 }) as AgentMessage;

it("offers a person their own messages, back to the first one that somebody else wrote after", () => {
  expect(rewindableMessages([ask("1"), answer("a"), ask("2"), answer("b"), ask("3")], MINE)).toEqual(["3", "2", "1"]);
  expect(rewindableMessages([ask("1"), ask("2", by("her-account")), answer("b"), ask("3")], MINE)).toEqual(["3"]);
  expect(rewindableMessages([ask("1"), ask("2", by("her-account"))], MINE)).toEqual([]);
  // The workspace's owner may take back everybody's.
  expect(rewindableMessages([ask("1"), ask("2", by("her-account")), ask("3", {})], { ...MINE, owner: true })).toEqual(["3", "2", "1"]);
  // One that joined a running turn is part of it, and still somebody's.
  expect(rewindableMessages([ask("1"), ask("2", { ...by(ME), steeredTurnId: "1" })], MINE)).toEqual(["1"]);
  expect(rewindableMessages([ask("1"), ask("2", { ...by("her-account"), steeredTurnId: "1" })], MINE)).toEqual([]);
  // Nobody knows who wrote it, and a computer without accounts knows only devices.
  expect(rewindableMessages([ask("1", {})], MINE)).toEqual([]);
  expect(rewindableMessages([ask("1", by(null, "this-mac")), ask("2", by(null, "another"))], MINE)).toEqual([]);
  expect(rewindableMessages([ask("1", by(null, "another")), ask("2", by(null, "this-mac"))], MINE)).toEqual(["2"]);
});

beforeEach(() => { h.connected = true; h.rights.mockReset().mockResolvedValue(MINE); });

function mount() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div")), seen: (ReadonlySet<string> | null)[] = [];
  onTestFinished(() => { act(() => root.unmount()); vi.unstubAllGlobals(); });
  function Probe({ chatId, messages, active }: { chatId: string; messages: AgentMessage[]; active: boolean }) {
    seen.push(useRemoteRewinds(chatId, messages, active));
    return null;
  }
  return { last: () => seen.at(-1), show: (chatId: string, messages: AgentMessage[], active = true) => act(async () => root.render(createElement(Probe, { chatId, messages, active }))) };
}
const CHAT = remoteScopedId({ hostId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", workspaceId: "22222222-2222-4222-8222-222222222222" }, "44444444-4444-4444-8444-444444444444");

it("asks a chat's own computer once, and keeps the answer the same while an answer grows", async () => {
  const p = mount(), first = [ask("1"), answer("a")];
  await p.show(CHAT, first);
  const before = p.last();
  expect([...before!]).toEqual(["1"]);
  await p.show(CHAT, [ask("1"), answer("a"), answer("b")]);
  expect(p.last()).toBe(before);
  await p.show(CHAT, [ask("1"), answer("a"), ask("2")]);
  expect([...p.last()!]).toEqual(["2", "1"]);
  expect(h.rights).toHaveBeenCalledExactlyOnceWith(CHAT);
});

it("offers nothing without the computer, its yes, or for a chat on this Mac", async () => {
  const p = mount(), rows = [ask("1")];
  await p.show("local-chat", rows);
  expect([p.last(), h.rights.mock.calls.length]).toEqual([null, 0]);
  await p.show(CHAT, rows, false);
  expect([p.last(), h.rights.mock.calls.length]).toEqual([null, 0]);
  await p.show(CHAT, rows);
  expect(p.last()?.size).toBe(1);
  h.connected = false;
  await act(async () => h.listeners.forEach(listener => listener()));
  expect(p.last()).toBeNull();
  h.connected = true; h.rights.mockResolvedValue(null);
  await act(async () => h.listeners.forEach(listener => listener()));
  await p.show(CHAT, rows);
  expect(p.last()).toBeNull();
});
