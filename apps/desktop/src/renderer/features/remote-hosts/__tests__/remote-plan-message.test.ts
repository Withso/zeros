// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Editor } from "@tiptap/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { remoteScopedId, remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import type { RemoteQueueView } from "../../../platform/bridge/remote-chat-queues";
import { RemoteHostBridge, type RemoteHostView } from "../../../platform/bridge/remote-host-bridge";
import { setRemoteRouter } from "../../../platform/bridge/remote-router";

const toasts = vi.hoisted(() => ({ error: vi.fn(), info: vi.fn() }));
vi.mock("@/renderer/shared/ui/primitives/elements", async original => ({ ...await original<object>(), toast: toasts }));
import { useWorkspaceStore } from "../../../state/workspace-store";
import { useSessionsStore } from "../../agent/sessions-store";
import { RemoteChatDock } from "../remote-chat-dock";

const HOST = "33333333-3333-4333-8333-333333333333", WORKSPACE = "44444444-4444-4444-8444-444444444444", CHAT = "55555555-5555-4555-8555-555555555555", TURN = "77777777-7777-4777-8777-777777777777";
const target = { hostId: HOST, workspaceId: WORKSPACE }, id = remoteScopedId(target, CHAT);
const answer = vi.fn(async (..._args: unknown[]): Promise<{ ok: boolean; reason?: string }> => ({ ok: true })), sent = vi.fn(async (_chat: string, _action: object) => {});
let bridge: RemoteHostBridge, parent: HTMLDivElement, unmount: () => void, happened: string[], seq: number;
const waiting = { operationId: "op-1", text: "Write the tests first", cut: false, state: "unsent", sender: null } as const;
let queue: RemoteQueueView;

const event = (body: object) => act(async () => { seq += 1; bridge.apply({ kind: "event", hostId: HOST, stream: "66666666-6666-4666-8666-666666666666", seq, order: { bootId: HOST, sequence: seq }, event: { workspaceId: WORKSPACE, chatId: CHAT, turnId: TURN, ...body } } as never); });
const asksForPlan = (requestId = "88888888-8888-4888-8888-888888888888") => event({ kind: "permission", requestId, resolverEpoch: 1, expiresAt: Date.now() + 60_000, title: "ExitPlanMode: # Add a line" });
const editor = () => (parent.querySelector("[role=textbox]") as unknown as { editor: Editor }).editor;
const box = () => editor().getText({ blockSeparator: "\n" });
const type = (text: string) => act(async () => { editor().commands.insertContent({ type: "text", text }); });
const buttons = () => [...parent.querySelectorAll("button")];
const named = (name: string) => buttons().find(button => (button.getAttribute("aria-label") ?? button.textContent) === name);
const press = (name: string) => act(async () => { named(name)!.click(); await new Promise(resolve => setTimeout(resolve, 0)); });

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  seq = 0; happened = [];
  queue = { messages: [], failed: [], paused: null, pausedHere: false, turnId: TURN, choice: { modeId: "plan", modelId: "claude-opus" } } as unknown as RemoteQueueView;
  const none = async () => ({ ok: false, reason: "not-available" });
  bridge = new RemoteHostBridge({ active: () => true, commands: { read: none, open: none, operations: none, answer: async (...args: unknown[]) => { happened.push((args[2] as { decision: string }).decision); return answer(...args); },
    prompts: async () => ({ ok: true, result: { prompts: [], failed: [], deviceId: "me" } }), drafts: none, draft: none } as never });
  setRemoteRouter(bridge);
  vi.spyOn(bridge.queues, "view").mockImplementation(() => queue);
  vi.spyOn(bridge.queues, "act").mockImplementation(async (chat, action) => { if (action.do === "list") return; happened.push(action.do); await sent(chat, action); });
  const host = { hostId: HOST, name: "studio", hostKeyFingerprint: "", sshKeyFingerprint: null, lastSeen: 0, repositoryLabels: {}, connected: true, state: null, grant: { repositories: { web: ["read", "run-agent"] } }, pairing: "p" } as RemoteHostView;
  bridge.apply({ kind: "hosts", enabled: true, hosts: [host] });
  bridge.apply({ kind: "sync", hostId: HOST, stream: "66666666-6666-4666-8666-666666666666", seq: 0, mode: "resynced", requests: [], snapshot: { order: { bootId: HOST, sequence: 0 }, workspaces: [], requests: [], transcripts: [], transcriptsTruncated: false, workspacesTruncated: false } } as never);
  useSessionsStore.setState({ sessions: { [id]: { messages: [{ id: "1", kind: "tool", toolCallId: "p", toolKind: "switch_mode", title: "ExitPlanMode", status: "in_progress", createdAt: 1, rawInput: { plan: "# Add a line" } }] } } as never });
  parent = document.body.appendChild(document.createElement("div"));
  Object.assign(parent.dataset, { paneRoot: "", paneFocused: "true" });
  const root = createRoot(parent);
  unmount = () => act(() => root.unmount());
  await act(async () => root.render(createElement(RemoteChatDock, { surfaceActive: true, chat: { id, folder: remoteWorkspaceKey(target), agentId: "claude", title: "Menu" } as never })));
});
afterEach(() => { unmount(); parent.remove(); setRemoteRouter(null); useSessionsStore.setState({ sessions: {} }); vi.unstubAllGlobals(); vi.restoreAllMocks(); answer.mockReset().mockResolvedValue({ ok: true }); sent.mockReset().mockResolvedValue(undefined); vi.clearAllMocks(); });

it("stops the turn by its shortcut, and not while a plan waits, as its button", async () => {
  const stop = vi.spyOn(bridge.queues, "stop").mockResolvedValue(undefined as never);
  useWorkspaceStore.setState({ activePage: "workspace", activeChatId: id } as never);
  const key = () => act(async () => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", metaKey: true, shiftKey: true, bubbles: true, cancelable: true })); });
  await key();
  expect(stop).toHaveBeenCalledOnce();
  await asksForPlan();
  await key();
  expect(stop).toHaveBeenCalledOnce();
});

it("refuses the plan that waits with what is written instead, and then sends it to be planned again", async () => {
  expect(named("Stop agent")).toBeDefined();
  await asksForPlan();
  // As on this Mac: the turn waits for the person, so there is a message to send and no turn to stop.
  expect(named("Stop agent")).toBeUndefined();
  await type("Two lines, please");
  await press("Send message");
  expect(happened).toEqual(["deny", "save"]);
  expect(sent).toHaveBeenCalledExactlyOnceWith(id, expect.objectContaining({ do: "save", text: "Two lines, please", modeId: "plan", modelId: "claude-opus" }));
  expect(box()).toBe("");
});

it("takes what is written along with Approve, in the mode that the chat goes back to", async () => {
  await asksForPlan();
  expect(named("Approve")).toBeDefined();
  await type("Then run the tests");
  await press("Approve with note");
  expect(happened).toEqual(["allow", "save"]);
  // Its computer knows that mode by then, and this window may still show Plan.
  expect(sent.mock.calls[0]![1]).toEqual({ do: "save", operationId: expect.any(String), text: "Then run the tests", modelId: "claude-opus" });
  expect(box()).toBe("");
});

it("approves alone while nothing is written", async () => {
  await asksForPlan();
  await press("Approve");
  expect(happened).toEqual(["allow"]);
});

it.each([
  ["Send message", { ok: false, reason: "expired" }], ["Approve with note", { ok: false, reason: "expired" }], ["Send message", { ok: false, reason: "host-operation-failed" }], ["Approve with note", null],
])("keeps what is written and sends nothing where the answer didn't count: %s, %o", async (name, result) => {
  answer.mockImplementation(async () => { if (!result) throw new Error("gone"); return result; });
  await asksForPlan();
  await type("Two lines, please");
  await press(name);
  expect(happened).toEqual([name === "Send message" ? "deny" : "allow"]);
  expect(box()).toBe("Two lines, please");
});

it("answers nothing while what is written is too long to be sent", async () => {
  await asksForPlan();
  await type("x".repeat(120_000));
  await press("Send message");
  await press("Approve with note");
  expect([happened, toasts.error.mock.calls.length]).toEqual([[], 2]);
});

it("leaves a waiting message that is being changed out of Approve", async () => {
  queue = { ...queue, messages: [waiting] } as unknown as RemoteQueueView;
  await asksForPlan();
  await press("Edit");
  expect(box()).toBe("Write the tests first");
  await press("Approve");
  expect([happened, box()]).toEqual([["allow"], "Write the tests first"]);
});
