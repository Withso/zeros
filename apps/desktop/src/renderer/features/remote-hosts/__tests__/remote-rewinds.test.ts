// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type { AgentMessage } from "@zeros/protocol/agent-messages";
import { remoteScopedId, remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import type { RewindRights } from "../../../platform/bridge/remote-rewinds";
import type { ComposerAttachment } from "../../agent/composer-attachments";
import { rewindableMessages, resendRemoteMessage, useRemoteEditBox, useRemoteRewinds } from "../remote-rewinds";

const h = vi.hoisted(() => ({ connected: true, rights: vi.fn(), listeners: new Set<() => void>(), takes: vi.fn(async () => true), rewind: vi.fn(async () => null), sent: vi.fn(), remove: vi.fn(), bring: vi.fn(async () => {}), held: vi.fn(() => false) }));
const bridge = { connected: () => h.connected, rewindRights: h.rights, takesFiles: () => false, readTakesFiles: h.takes, rewind: h.rewind, attachments: { remove: h.remove, bring: h.bring }, queues: { drafts: { names: h.held } } };
vi.mock("../../agent/file-attachment-transfer", () => ({ ensureFileAttachment: h.sent }));
vi.mock("@/renderer/shared/ui/primitives/elements", () => ({ toast: { error: vi.fn(), info: vi.fn() } }));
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

beforeEach(() => { vi.clearAllMocks(); h.connected = true; h.rights.mockReset().mockResolvedValue(MINE); });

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
const target = { hostId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", workspaceId: "22222222-2222-4222-8222-222222222222" }, CHAT = remoteScopedId(target, "44444444-4444-4444-8444-444444444444");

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

const FILE = "55555555-5555-4555-8555-555555555555";
/** From the message that is changed, or added to it. */
const file = (id: string, more: Partial<ComposerAttachment> = {}): ComposerAttachment => ({ id, contextAttachmentId: `att-${FILE}`, name: "plan.png", mimeType: "image/png", kind: "image", data: "", size: 3, validation: { ok: true }, ...more });

it("sends the files that are left before anything is taken back, and nothing without them", async () => {
  h.sent.mockRejectedValueOnce(new Error("Connect to that computer first."));
  expect(await resendRemoteMessage(CHAT, "2", "Better", [file("att-edit-1")])).toBe(false);
  // Here, and not on its computer yet: that one would refuse the words without it.
  h.bring.mockRejectedValueOnce(new Error("There is no space left on studio."));
  expect(await resendRemoteMessage(CHAT, "2", "Better", [file("att-edit-1")])).toBe(false);
  expect(h.rewind).not.toHaveBeenCalled();
  h.bring.mockImplementationOnce(async () => { expect(h.rewind).not.toHaveBeenCalled(); });
  h.sent.mockImplementationOnce(async () => { expect(h.rewind).not.toHaveBeenCalled(); });
  expect(await resendRemoteMessage(CHAT, "2", "Better", [file("att-edit-1")])).toBe(true);
  expect(h.sent).toHaveBeenLastCalledWith(remoteWorkspaceKey(target), expect.objectContaining({ id: "att-edit-1" }));
  expect(h.bring).toHaveBeenLastCalledWith(expect.objectContaining(target), [expect.objectContaining({ attachmentId: FILE })]);
  expect(h.rewind).toHaveBeenCalledExactlyOnceWith(CHAT, "2", "Better", [{ attachmentId: FILE, name: "plan.png", mimeType: "image/png", size: 3 }]);
  h.rewind.mockRejectedValueOnce(new Error("gone"));
  await expect(resendRemoteMessage(CHAT, "2", "Better", [])).rejects.toThrow("gone");
});

it("sets up the box in which a sent message is changed as its computer takes it now", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div")), seen: ReturnType<typeof useRemoteEditBox>[] = [];
  onTestFinished(() => { act(() => root.unmount()); vi.unstubAllGlobals(); });
  function Probe({ chatId, active }: { chatId: string; active: boolean }) { seen.push(useRemoteEditBox(chatId, active)); return null; }
  const show = (chatId: string, active = true) => act(async () => root.render(createElement(Probe, { chatId, active }))), box = () => seen.at(-1)!;
  await show("local-chat");
  expect([box(), h.takes.mock.calls.length]).toEqual([null, 0]);
  // Nobody changes a message there now, so nobody asks.
  await show(CHAT, false);
  expect([box().stageIntoContextGraph, typeof box().without?.files, h.takes.mock.calls.length]).toEqual([false, "function", 0]);
  await show(CHAT);
  expect(box()).toMatchObject({ stageIntoContextGraph: true, discoverSkills: false, without: {}, offersCommand: expect.any(Function) });
  expect(box().without).not.toHaveProperty("files");
  // One that was added and taken out again leaves its computer. Those of the sent message stay with it, and so does one that a box holds.
  box().onAttachmentsRemoved!([file("att-edit-1"), file(`att-${FILE}`, { contextAttachmentId: undefined })]);
  expect(h.remove).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(target), FILE);
  h.held.mockReturnValueOnce(true);
  box().onAttachmentsRemoved!([file(`att-${FILE}`)]);
  expect(h.remove).toHaveBeenCalledOnce();
  h.connected = false;
  await act(async () => h.listeners.forEach(listener => listener()));
  // A file waits on this Mac until that computer is back.
  expect([box().stageIntoContextGraph, box().without?.files]).toEqual([true, undefined]);
});
