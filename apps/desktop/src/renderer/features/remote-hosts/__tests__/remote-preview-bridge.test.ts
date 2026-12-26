// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import { remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { RemoteHostBridge, type RemoteHostCommands, type RemoteHostsMessage } from "../../../platform/bridge/remote-host-bridge";
import { setRemoteRouter } from "../../../platform/bridge/remote-router";
import { sidebarPreviewText } from "../../../shell/sidebar-workspace-preview";
import { useRemotePreview } from "../remote-preview";

const HOST = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", WS = "22222222-2222-4222-8222-222222222222", KEY = remoteWorkspaceKey({ hostId: HOST, workspaceId: WS });
const id = (kind: number, n: number) => `${String(kind).repeat(8)}-${String(kind).repeat(4)}-4${String(kind).repeat(3)}-8${String(kind).repeat(3)}-${String(n).padStart(12, "0")}`;
const CHAT = id(4, 1), TURN = id(5, 1), STREAM = id(8, 1), order = { bootId: id(7, 1), sequence: 1 };

it("follows a turn there while it is shown, and leaves nothing once this person's access is gone", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const entries = [{ seq: 1, turnId: TURN, recordedAt: 1, kind: "user", text: "Fix the login" }];
  const read = vi.fn(async (_host: string, operation: string): Promise<{ ok: boolean; reason?: string; result?: unknown }> =>
    operation === "chats.list" ? { ok: true, result: { chats: [{ chatId: CHAT, title: "Fix the login", agentId: "claude", updatedAt: 5 }] } }
    : operation === "messages.window" ? { ok: true, result: { chatId: CHAT, entries: structuredClone(entries), hasOlder: false } } : { ok: false, reason: "not-available" });
  const refused = async () => ({ ok: false, reason: "not-available" });
  const scope = {
    placement: "remote", accountId: "acct_1", owner: "personal", ownerId: "acct_1", projectId: "web", repositoryId: "web", workspaceId: WS, chatId: WS,
    hostId: HOST, profileId: id(6, 1), deviceId: id(6, 2), grantEpoch: 1, pairingId: "alias", bindingGeneration: 3, accessRevision: "grant-1",
  };
  const bridge = new RemoteHostBridge({
    commands: new Proxy({ read, open: async () => ({ ok: true, result: { scope } }) }, { get: (of, name) => Reflect.get(of, name) ?? refused }) as unknown as RemoteHostCommands, active: () => true, now: () => 1_000,
  });
  bridge.apply({ kind: "hosts", enabled: true, hosts: [{ hostId: HOST, name: "studio", hostKeyFingerprint: "", sshKeyFingerprint: null, lastSeen: null, repositoryLabels: {}, connected: true, state: null, grant: { repositories: { web: ["read"] } }, pairing: "a" }] });
  setRemoteRouter(bridge);
  bridge.apply({ kind: "sync", hostId: HOST, stream: STREAM, seq: 0, mode: "resynced", requests: [], snapshot: { order, workspaces: [], requests: [], transcripts: [], transcriptsTruncated: false, workspacesTruncated: false } });
  let seen: ReturnType<typeof useRemotePreview>;
  const root = createRoot(document.createElement("div")), View = () => { seen = useRemotePreview(KEY); return null; };
  onTestFinished(() => { act(() => root.unmount()); setRemoteRouter(null); vi.unstubAllGlobals(); });
  const now = () => [seen.chat?.title, sidebarPreviewText(seen.messages)];
  await act(async () => root.render(createElement(View)));
  await vi.waitFor(() => expect(now()).toEqual(["Fix the login", "Fix the login"]));

  await act(async () => bridge.apply({ kind: "event", hostId: HOST, stream: STREAM, seq: 1, order: { ...order, sequence: 2 }, event: { workspaceId: WS, chatId: CHAT, turnId: TURN, kind: "text", text: "The redirect loops." } }));
  await vi.waitFor(() => expect(now()).toEqual(["Fix the login", "The redirect loops."]), 3_000);

  read.mockImplementation(async () => ({ ok: false, reason: "unknown-workspace" }));
  await act(async () => bridge.apply({ kind: "access", hostId: HOST, changed: [], removed: [WS] } as RemoteHostsMessage));
  expect(seen!).toEqual({ chat: null, messages: [] });
});
