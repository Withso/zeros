import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Editor } from "@tiptap/react";
import { vi } from "vitest";
import { remoteScopedId, remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import type { RemoteQueueView } from "../../../platform/bridge/remote-chat-queues";
import { RemoteHostBridge, type RemoteHostCommands, type RemoteHostView } from "../../../platform/bridge/remote-host-bridge";
import { mainFiles } from "../../../harnesses/main-files";
import { setRemoteRouter } from "../../../platform/bridge/remote-router";
import { FrameProvider } from "../../agent/next/look";
import { useSessionsStore } from "../../agent/sessions-store";
import { RemoteChatDock } from "../remote-chat-dock";
import { clickLater } from "../../agent/__tests__/after-the-wait";

const HOST = "33333333-3333-4333-8333-333333333333", WORKSPACE = "44444444-4444-4444-8444-444444444444", CHAT = "55555555-5555-4555-8555-555555555555", STREAM = "66666666-6666-4666-8666-666666666666";
export const TURN = "77777777-7777-4777-8777-777777777777";
const target = { hostId: HOST, workspaceId: WORKSPACE };
/** What its computer answers when the workspace is opened. */
const SCOPE = { placement: "remote", accountId: "acct_me", owner: "personal", ownerId: "acct_me", projectId: "web", repositoryId: "web", workspaceId: WORKSPACE, chatId: WORKSPACE,
  hostId: HOST, profileId: "99999999-9999-4999-8999-999999999999", deviceId: "88888888-8888-4888-8888-888888888888", grantEpoch: 1, pairingId: "alias", bindingGeneration: 1, accessRevision: "grant-1" };
export const DOCK_CHAT = remoteScopedId(target, CHAT);

/** The message box of a chat on another computer, with the real bridge. `queue` is what waits there. */
export async function openDock({ agentId = "claude", commands = {}, queue = {} }: { agentId?: string; commands?: Partial<Record<keyof RemoteHostCommands, unknown>>; queue?: Partial<RemoteQueueView> } = {}) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Object.assign(Element.prototype, { scrollIntoView() {} });
  for (const kind of [Element, Range, Text]) Object.assign(kind.prototype, { getClientRects: () => [], getBoundingClientRect: () => new DOMRect() });
  const none = async () => ({ ok: false, reason: "not-available" }), sent = vi.fn(async (_chat: string, _action: object) => {});
  let seq = 0, shown = { messages: [], failed: [], paused: null, pausedHere: false, turnId: null, ...queue } as RemoteQueueView;
  const bridge = new RemoteHostBridge({ active: () => true, commands: { read: none, open: async () => ({ ok: true, result: { scope: SCOPE } }), operations: none, operate: none, prompts: async () => ({ ok: true, result: { prompts: [], failed: [], deviceId: "me" } }), files: (...args: Parameters<RemoteHostCommands["files"]>) => main.files(...args), ...commands } as unknown as RemoteHostCommands });
  setRemoteRouter(bridge);
  // Main's part with the box's files, over the same computer.
  const main = mainFiles({ connected: () => bridge.connected(DOCK_CHAT), operate: (_place, operation, params) => (commands.operate as RemoteHostCommands["operate"] | undefined ?? none)(HOST, operation, { kind: "workspace", ...target }, params), tell: moved => bridge.apply(moved) });
  vi.spyOn(bridge.queues, "view").mockImplementation(() => shown);
  vi.spyOn(bridge.queues, "act").mockImplementation(async (chat, action) => { if (action.do !== "list") await sent(chat, action); });
  const host = { hostId: HOST, name: "studio", hostKeyFingerprint: "", sshKeyFingerprint: null, lastSeen: 0, repositoryLabels: {}, connected: true, state: null, grant: { repositories: { web: ["read", "run-agent"] } }, pairing: "p" } as RemoteHostView;
  const hosts = (change: Partial<RemoteHostView> = {}) => bridge.apply({ kind: "hosts", enabled: true, hosts: [{ ...host, ...change }] });
  hosts();
  bridge.apply({ kind: "sync", hostId: HOST, stream: STREAM, seq: 0, mode: "resynced", requests: [], snapshot: { order: { bootId: HOST, sequence: 0 }, workspaces: [], requests: [], transcripts: [], transcriptsTruncated: false, workspacesTruncated: false } } as never);
  const parent = document.body.appendChild(document.createElement("div")), root = createRoot(parent);
  Object.assign(parent.dataset, { paneRoot: "", paneFocused: "true" });
  const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  const draw = () => act(async () => root.render(createElement(FrameProvider, null, createElement(RemoteChatDock, { surfaceActive: true, chat: { id: DOCK_CHAT, folder: remoteWorkspaceKey(target), agentId, title: "Menu" } as never }))));
  await draw();
  await settle();
  const editor = () => (parent.querySelector("[role=textbox]") as unknown as { editor: Editor }).editor;
  const named = (name: string) => [...document.querySelectorAll("button")].find(button => (button.getAttribute("aria-label") ?? button.textContent) === name);
  return {
    bridge, parent, sent, named, settle, draw,
    connection: (connected: boolean, reconnects?: true) => act(async () => { hosts({ connected, reconnects }); }),
    event: (body: object) => act(async () => { seq += 1; bridge.apply({ kind: "event", hostId: HOST, stream: STREAM, seq, order: { bootId: HOST, sequence: seq }, event: { workspaceId: WORKSPACE, chatId: CHAT, turnId: TURN, ...body } } as never); await new Promise(resolve => setTimeout(resolve, 0)); }),
    queue: (change: Partial<RemoteQueueView>) => { shown = { ...shown, ...change }; },
    box: () => editor().getText({ blockSeparator: "\n" }),
    type: (text: string) => act(async () => { editor().commands.insertContent({ type: "text", text }); await new Promise(resolve => setTimeout(resolve, 0)); }),
    press: async (name: string) => { await act(async () => { clickLater(named(name)!); }); await settle(); },
    close: () => { act(() => root.unmount()); parent.remove(); setRemoteRouter(null); useSessionsStore.setState({ sessions: {} }); vi.unstubAllGlobals(); vi.restoreAllMocks(); },
  };
}
