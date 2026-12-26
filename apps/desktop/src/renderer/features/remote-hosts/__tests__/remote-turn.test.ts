// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, onTestFinished, vi } from "vitest";
import type { AgentMessage } from "@zeros/protocol/agent-messages";
import { remoteScopedId, remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { RemoteHostBridge, type RemoteHostCommands, type RemoteHostView, type RemoteHostsMessage } from "../../../platform/bridge/remote-host-bridge";
import { setRemoteRouter } from "../../../platform/bridge/remote-router";
import { confirmNewRemoteChat, newRemoteChat } from "../../../state/remote-new-chats";
import { TurnEventList } from "../../agent/turn-event-list";
import { useRemoteTurn } from "../remote-turn";

const target = { hostId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", workspaceId: "22222222-2222-4222-8222-222222222222" };
const CHAT = "44444444-4444-4444-8444-444444444444", TURN = "77777777-7777-4777-8777-777777777777", REQUEST = "88888888-8888-4888-8888-888888888888";
const said = (turnId: string) => ({ id: turnId, turnId, kind: "text", role: "user", text: "Fix it", createdAt: 1 }) as AgentMessage;

function open() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // What this computer can do is asked before its queue is.
  const asks = vi.fn(async () => ({ ok: false, reason: "not-available" }));
  const bridge = new RemoteHostBridge({ active: () => true, commands: {
    read: asks, open: asks, operations: asks,
    prompts: async () => ({ ok: true, result: { prompts: [], failed: [], deviceId: "me" } }),
  } as unknown as RemoteHostCommands });
  setRemoteRouter(bridge);
  const host: RemoteHostView = {
    hostId: target.hostId, name: "studio", hostKeyFingerprint: "", sshKeyFingerprint: null, lastSeen: null, repositoryLabels: {}, connected: true, state: null,
    grant: { repositories: { web: ["read"] } }, pairing: "a",
  };
  bridge.apply({ kind: "hosts", enabled: true, hosts: [host] });
  let sequence = 0, seq = 0;
  const frame = (body: object) => act(async () => bridge.apply({ hostId: target.hostId, stream: "66666666-6666-4666-8666-666666666666", seq: seq++, ...body } as RemoteHostsMessage));
  const connection = (change: Partial<RemoteHostView>) => act(async () => bridge.apply({ kind: "hosts", enabled: true, hosts: [{ ...host, ...change }] }));
  const order = () => ({ bootId: "99999999-9999-4999-8999-999999999999", sequence: sequence++ });
  const event = (event: object) => frame({ kind: "event", order: order(), event: { workspaceId: target.workspaceId, chatId: CHAT, turnId: TURN, ...event } });
  const sync = () => frame({ kind: "sync", mode: "resynced", snapshot: { order: order(), workspaces: [], requests: [], transcripts: [], transcriptsTruncated: false, workspacesTruncated: false }, requests: [] });
  const parent = document.createElement("div"), root = createRoot(parent);
  onTestFinished(() => { act(() => root.unmount()); setRemoteRouter(null); vi.unstubAllGlobals(); });
  let seen: ReturnType<typeof useRemoteTurn>["plan"] = null;
  function Turn({ chatId, messages, leading, agentId }: { chatId: string; messages: AgentMessage[]; leading?: AgentMessage; agentId?: string }) {
    const { running, asking, offline, plan } = useRemoteTurn(chatId, messages, true, leading, agentId);
    seen = plan;
    return `${running ? "running" : "over"}${asking ? ", asking" : ""}${offline ? ", offline" : ""}`;
  }
  const show = (chatId: string, ...messages: AgentMessage[]) => act(async () => root.render(createElement(Turn, { chatId, messages })));
  const showFrom = (leading: AgentMessage, ...messages: AgentMessage[]) =>
    act(async () => root.render(createElement(Turn, { chatId: remoteScopedId(target, CHAT), messages, leading })));
  /** What the shared transcript is told that waits, once this agent's chat shows these. */
  const plan = async (agentId: string, ...messages: AgentMessage[]) => {
    await act(async () => root.render(createElement(Turn, { chatId: remoteScopedId(target, CHAT), messages, agentId })));
    return seen;
  };
  const cards = (...all: object[]) => act(async () => bridge.apply({ kind: "handouts", cards: all, elsewhere: [] } as unknown as RemoteHostsMessage));
  return { asks, cards, plan, sync, event, show, showFrom, connection, text: () => parent.textContent };
}

it("runs from its prompt until the computer ends it, also while it waits for an approval", async () => {
  const t = open(), chatId = remoteScopedId(target, CHAT);
  await t.sync();
  await t.show(chatId, said("before"));
  expect(t.text()).toBe("over");
  await t.event({ kind: "text", text: "On it" });
  // The new prompt isn't shown yet, and the turn above it is over.
  expect(t.text()).toMatch(/^over/);
  await t.show(chatId, said("before"), said(TURN));
  expect(t.text()).toBe("running");
  await t.event({ kind: "permission", requestId: REQUEST, resolverEpoch: 1, expiresAt: Date.now() + 60_000, title: "Bash: ls" });
  expect(t.text()).toBe("running, asking");
  // As last seen, while the app connects again.
  await t.connection({ connected: false, reconnects: true });
  expect(t.text()).toBe("running, asking, offline");
  await t.connection({ reconnects: true });
  await t.event({ kind: "done", stopReason: "end_turn" });
  expect(t.text()).toBe("over");
});

it("waits for the person while its agent asks to hand work to another computer", async () => {
  const t = open();
  await t.sync();
  await t.show(remoteScopedId(target, CHAT), said(TURN));
  await t.event({ kind: "text", text: "On it" });
  await t.cards({ askId: REQUEST, hostId: target.hostId, draft: { from: { workspaceId: target.workspaceId, chatId: CHAT } } });
  expect(t.text()).toBe("running, asking");
  await t.cards();
  expect(t.text()).toBe("running");
});

it("doesn't say that something works on a computer that is offline, and goes on once it is back", async () => {
  const t = open();
  await t.sync();
  await t.show(remoteScopedId(target, CHAT), said(TURN));
  await t.event({ kind: "text", text: "On it" });
  expect(t.text()).toBe("running");
  await t.connection({ connected: false, reconnects: true });
  expect(t.text()).toBe("running, offline");
  await t.connection({ reconnects: true });
  expect(t.text()).toBe("running");
});

it("runs also when its prompt can't be shown, or is above the messages shown", async () => {
  const t = open(), answer = { id: "answer", turnId: "local", kind: "text", role: "agent", text: "Step 90", createdAt: 2 } as AgentMessage;
  await t.sync();
  await t.event({ kind: "text", text: "On it" });
  await t.show(remoteScopedId(target, CHAT), said("before"),
    { id: "local", turnId: TURN, kind: "unknown", rawPayload: {}, userTurn: {}, createdAt: 1 } as AgentMessage, answer);
  expect(t.text()).toBe("running");
  await t.showFrom(said("before"), answer);
  expect(t.text()).toBe("over");
  await t.showFrom(said(TURN), answer);
  expect(t.text()).toBe("running");
});

it("runs no more once its computer is left", async () => {
  const t = open();
  await t.sync();
  await t.show(remoteScopedId(target, CHAT), said(TURN));
  await t.event({ kind: "text", text: "On it" });
  expect(t.text()).toBe("running");
  await t.connection({ connected: false });
  expect(t.text()).toBe("over");
});

it("asks a computer nothing about a chat it doesn't have yet", async () => {
  const t = open(), chat = newRemoteChat(remoteWorkspaceKey(target));
  await t.sync();
  await t.show(chat.id);
  expect(t.asks).not.toHaveBeenCalled();
  await act(async () => confirmNewRemoteChat(chat.id));
  await vi.waitFor(() => expect(t.asks).toHaveBeenCalled());
});

const step = (id: string, change: object = {}) => ({ id, turnId: TURN, kind: "tool", toolCallId: id, title: "Read", toolKind: "read", status: "completed", content: [], createdAt: 2, updatedAt: 2, settledAt: 2, ...change }) as unknown as AgentMessage;
/** As a computer sends it: it runs until the person has decided. */
const planned = (id = "plan", change: object = {}) => step(id, { title: "ExitPlanMode", toolKind: "switch_mode", status: "in_progress", rawInput: { plan: "# Add a line" }, settledAt: undefined, ...change });
const asks = (title = "ExitPlanMode: # Add a line") => ({ kind: "permission", requestId: REQUEST, resolverEpoch: 1, expiresAt: Date.now() + 60_000, title });

it("keeps the plan that waits for the person in sight, where the steps before it are folded", async () => {
  const t = open(), messages = [said(TURN), step("a"), step("b"), planned()];
  await t.sync();
  await t.event({ kind: "text", text: "On it" });
  expect(await t.plan("claude", ...messages)).toBeNull();
  await t.event(asks());
  const waits = await t.plan("claude", ...messages);
  const shown = (pendingPermission: typeof waits) => renderToStaticMarkup(createElement(TurnEventList, { events: messages.slice(1), isActive: true, isStreaming: true, showActivity: true, ctx: {
    isStreaming: true, lastMessageId: null, activeTurnStartedAt: 1, editBaselines: new Map(), pendingPermission, pendingQuestionToolCallIds: new Set(), chatId: null, setMode: null, subagentChildren: new Map() } } as never));
  expect([shown(null), shown(waits)].map(html => [html.includes("Working for"), html.includes("Add a line"), html.includes("Plan ready for review")])).toEqual([[true, false, false], [true, true, true]]);
  // The same one while the answer grows, so no settled turn is drawn again.
  expect(await t.plan("claude", ...messages)).toBe(waits);
  await t.event({ kind: "done", stopReason: "end_turn" });
  expect(await t.plan("claude", ...messages)).toBeNull();
});

it.each([
  ["another agent's words", "codex", "ExitPlanMode: # Add a line", planned()], ["a command", "claude", "Bash: npm test", planned()], ["an earlier computer's request", "claude", 'ExitPlanMode: {"plan":"# Add a line"}', planned()],
  ["a plan that was answered", "claude", "ExitPlanMode: # Add a line", planned("plan", { status: "completed" })], ["a step without a plan", "claude", "ExitPlanMode: # Add a line", planned("plan", { rawInput: {} })],
])("holds nothing in sight for %s", async (_what, agentId, title, last) => {
  const t = open();
  await t.sync();
  await t.event({ kind: "text", text: "On it" });
  await t.event(asks(title));
  expect(await t.plan(agentId, said(TURN), step("a"), last)).toBeNull();
});
