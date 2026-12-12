import { afterEach, describe, expect, it, vi } from "vitest";
import { remoteScopedId, remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { RuntimeClient, parseRuntimeConnectionTarget } from "../ws-client";
import { WorkspaceRuntimeClient, type CloudPeer } from "../workspace-runtime-client";
import { cloudRequestTarget, REMOTE_UNAVAILABLE_MESSAGE } from "../cloud-runtime-wire";
import { cloudScopedId, cloudWorkspaceKey, type CloudWorkspaceTarget } from "../cloud-workspace-key";
import { resolveBridgeWorkspaceIdForCwd } from "../workspace-id-resolver";
import { bridgeChatTitleSeedsByOwner } from "../workspace-bridge";
import type { BridgeMessage } from "../messages";

const HOST_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const HOST_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const WS = "22222222-2222-4222-8222-222222222222";
const cloud: CloudWorkspaceTarget = { organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: WS };
const remoteKey = remoteWorkspaceKey({ hostId: HOST_A, workspaceId: WS });
const remoteChat = remoteScopedId({ hostId: HOST_A, workspaceId: WS }, "chat-1");
const REMOTE_VALUES = [remoteKey, `${remoteKey}/src/app.ts`, remoteChat, "remote://not-a-host", "REMOTE:whatever"];

function setup() {
  const request = vi.fn(async (message: Record<string, unknown>) =>
    ({ type: "WORKSPACE_RESPONSE", op: message.op, result: { chats: [], chatDeletions: [] } }));
  const send = vi.fn();
  const peer = {
    client: { request, send, status: "connected", on: () => () => {}, onStatusChange: () => () => {} } as unknown as RuntimeClient,
    scope: { ...cloud, root: "/workspace/repo", engineWorkspaceId: "local-main" },
    release: vi.fn(),
  } as CloudPeer;
  const open = vi.fn(async () => peer);
  const localRequest = vi.spyOn(RuntimeClient.prototype, "request");
  const localConnected = vi.spyOn(RuntimeClient.prototype, "requestConnected");
  const localSend = vi.spyOn(RuntimeClient.prototype, "send");
  const localCapability = vi.spyOn(RuntimeClient.prototype, "supportsEngineCapability");
  const client = new WorkspaceRuntimeClient({ open, workspaces: () => [] });
  /** A refused remote action: zero Local dispatches and zero Cloud peer connections or calls. */
  const untouched = () => {
    expect(localRequest).not.toHaveBeenCalled();
    expect(localConnected).not.toHaveBeenCalled();
    expect(localSend).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  };
  return { client, untouched, localRequest, localSend, localCapability, request };
}

afterEach(() => vi.restoreAllMocks());

describe("remote destinations never reach Local or Cloud", () => {
  it.each(REMOTE_VALUES)("refuses request, connected request and send for %s", async value => {
    const { client, untouched } = setup();
    try {
      for (const message of [
        { type: "WORKSPACE_REQUEST", op: "git.status", params: { workspaceId: value } },
        { type: "WORKSPACE_REQUEST", op: "files.read", params: { cwd: value, path: "a.ts" } },
        { type: "WORKSPACE_REQUEST", op: "chats.list", params: { workspaceId: value } },
        { type: "WORKSPACE_REQUEST", op: "workspace.list", params: { cwd: value } },
        { type: "WORKSPACE_REQUEST", op: "workspace.archive", params: { workspaceId: value } },
        { type: "WORKSPACE_REQUEST", op: "turns.list", params: { after: { chatId: value } } },
      ]) {
        await expect(client.request(message as never)).rejects.toMatchObject({ message: REMOTE_UNAVAILABLE_MESSAGE, code: "REMOTE_UNAVAILABLE" });
        await expect(client.requestConnected(message as never)).rejects.toThrow(REMOTE_UNAVAILABLE_MESSAGE);
      }
      expect(() => client.send({ type: "AGENT_SEND", chatId: value, text: "hi" } as never)).toThrow(REMOTE_UNAVAILABLE_MESSAGE);
      expect(() => client.send({ type: "AGENT_CANCEL", chatId: value } as never)).toThrow(REMOTE_UNAVAILABLE_MESSAGE);
      expect(() => client.send({ type: "AGENT_PERMISSION_RESPONSE", chatId: value, permissionId: "p", response: { outcome: { outcome: "cancelled" } } } as never))
        .toThrow(REMOTE_UNAVAILABLE_MESSAGE);
      untouched();
    } finally { client.dispose(); }
  });

  it("refuses a batch write that carries a remote row without saving any part of it", async () => {
    const { client, untouched } = setup();
    try {
      await expect(client.request({ type: "WORKSPACE_REQUEST", op: "chats.bulkUpsert", params: { chats: [
        { id: "local-chat", cwd: "/Users/me/web" }, { id: remoteChat, cwd: remoteKey },
      ] } } as never)).rejects.toThrow(REMOTE_UNAVAILABLE_MESSAGE);
      untouched();
    } finally { client.dispose(); }
  });

  it.each([
    { chatIds: ["local-chat", remoteChat] },
    { sessionIds: ["local-session", remoteChat] },
    { excludeChatId: remoteChat, folder: "/Users/me/web" },
  ])("refuses a request whose id list carries a remote value: %o", async params => {
    const { client, untouched } = setup();
    try {
      await expect(client.request({ type: "WORKSPACE_REQUEST", op: "chats.titleSeeds", params } as never)).rejects.toThrow(REMOTE_UNAVAILABLE_MESSAGE);
      await expect(client.requestConnected({ type: "WORKSPACE_REQUEST", op: "chats.titleSeeds", params } as never)).rejects.toThrow(REMOTE_UNAVAILABLE_MESSAGE);
      untouched();
    } finally { client.dispose(); }
  });

  it("refuses a whole title batch with a remote chat before any read", async () => {
    const { client, untouched } = setup();
    try {
      await expect(bridgeChatTitleSeedsByOwner(client, ["local-chat", cloudScopedId(cloud, "chat"), remoteChat])).rejects.toThrow(REMOTE_UNAVAILABLE_MESSAGE);
      untouched();
    } finally { client.dispose(); }
  });

  it("reports no capabilities, no connection and no Local keys for a remote workspace", () => {
    const { client, localCapability } = setup();
    try {
      expect(client.supportsEngineCapability("design.lazy-preparation", remoteKey)).toBe(false);
      expect(localCapability).not.toHaveBeenCalled();
      expect(client.statusForWorkspace(remoteKey)).toBe("disconnected");
      const listener = vi.fn();
      client.onWorkspaceStatusChange(remoteKey, listener)();
      expect(listener).not.toHaveBeenCalled();
      expect(() => client.workspaceExecutionKey(remoteKey)).toThrow(REMOTE_UNAVAILABLE_MESSAGE);
      expect(() => client.workspaceAccessKey(remoteKey)).toThrow(REMOTE_UNAVAILABLE_MESSAGE);
      expect(client.fileReferencePath(remoteKey, "src/app.ts")).toBeNull();
    } finally { client.dispose(); }
  });

  it("drops remote rows from a Local list instead of showing them as Local", async () => {
    const { client, localRequest } = setup();
    localRequest.mockImplementation(async (message) => {
      const op = (message as { op?: string }).op;
      return {
      type: "WORKSPACE_RESPONSE", op, result: op === "workspace.list"
        ? { workspaces: [{ id: "w1", path: "/Users/me/web" }, { id: remoteKey, path: remoteKey }] }
        : { chats: [{ id: "c1", cwd: "/Users/me/web" }, { id: remoteChat, cwd: remoteKey }], chatDeletions: ["old", remoteChat] },
    } as unknown as BridgeMessage;
    });
    try {
      const chats = await client.request({ type: "WORKSPACE_REQUEST", op: "chats.list" } as never) as unknown as { result: Record<string, unknown[]> };
      expect(chats.result.chats).toEqual([{ id: "c1", cwd: "/Users/me/web" }]);
      expect(chats.result.chatDeletions).toEqual(["old"]);
      const workspaces = await client.request({ type: "WORKSPACE_REQUEST", op: "workspace.list" } as never) as unknown as { result: Record<string, unknown[]> };
      expect(workspaces.result.workspaces).toEqual([{ id: "w1", path: "/Users/me/web" }]);
    } finally { client.dispose(); }
  });

  it("keeps identical workspace ids on two hosts apart and away from Cloud", () => {
    const onA = remoteScopedId({ hostId: HOST_A, workspaceId: WS }, "chat");
    const onB = remoteScopedId({ hostId: HOST_B, workspaceId: WS }, "chat");
    expect(onA).not.toBe(onB);
    expect(() => cloudRequestTarget({ chatId: onA })).toThrow(REMOTE_UNAVAILABLE_MESSAGE);
    expect(() => cloudRequestTarget({ chatId: cloudScopedId(cloud, "chat"), params: { cwd: onB } })).toThrow(REMOTE_UNAVAILABLE_MESSAGE);
  });

  it("keeps a remote cwd out of Local workspace id lookup", async () => {
    const { localRequest } = setup();
    expect(await resolveBridgeWorkspaceIdForCwd({} as RuntimeClient, remoteKey)).toBeNull();
    expect(localRequest).not.toHaveBeenCalled();
  });

  it("refuses a remote runtime connection target", () => {
    expect(() => parseRuntimeConnectionTarget({ kind: "remote", hostId: HOST_A }, Date.now())).toThrow();
  });
});

describe("Local and Cloud routing are unchanged", () => {
  it("still sends Local requests to the Local engine and Cloud requests to their peer", async () => {
    const { client, localRequest, request } = setup();
    localRequest.mockResolvedValue({ type: "WORKSPACE_RESPONSE", op: "git.status", result: {} } as unknown as BridgeMessage);
    try {
      await client.request({ type: "WORKSPACE_REQUEST", op: "git.status", params: { workspaceId: "/Users/me/web" } } as never);
      expect(localRequest).toHaveBeenCalledTimes(1);
      expect(cloudRequestTarget({ params: { workspaceId: cloudWorkspaceKey(cloud) } })).toMatchObject(cloud);
      expect(cloudRequestTarget({ params: { chatIds: ["local-a", "local-b"], sessionIds: ["s1"], excludeChatId: "local-c" } })).toBeNull();
      expect(cloudRequestTarget({ params: { workspaceId: cloudWorkspaceKey(cloud), chatIds: [cloudScopedId(cloud, "a")] } })).toMatchObject(cloud);
      const other = { ...cloud, workspaceId: "33333333-3333-4333-8333-333333333333" };
      expect(() => cloudRequestTarget({ params: { workspaceId: cloudWorkspaceKey(cloud), chatIds: [cloudScopedId(other, "a")] } }))
        .toThrow("A request cannot cross cloud workspace boundaries");
      expect(request).not.toHaveBeenCalled();
    } finally { client.dispose(); }
  });
});
