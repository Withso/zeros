import { afterEach, describe, expect, it, vi } from "vitest";
import { remoteScopedId, remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { RuntimeClient, parseRuntimeConnectionTarget } from "../ws-client";
import { WorkspaceRuntimeClient, type CloudPeer } from "../workspace-runtime-client";
import { cloudIncoming, cloudOutgoing, cloudRequestTarget, REMOTE_UNAVAILABLE_MESSAGE } from "../cloud-runtime-wire";
import { cloudScopedId, cloudWorkspaceKey, type CloudWorkspaceTarget } from "../cloud-workspace-key";
import { resolveBridgeWorkspaceIdForCwd } from "../workspace-id-resolver";
import { bridgeChatTitleSeedsByOwner, bridgeFileRead, bridgeListDir, bridgeMcpValidateWorkingDirectory, bridgeWorkspaceLocate } from "../workspace-bridge";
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
  // Direct Cloud sockets and every other native transport go through this IPC.
  const nativeInvoke = vi.fn(async () => ({ direct: true }));
  vi.stubGlobal("window", { __ZEROS_NATIVE__: { invoke: nativeInvoke, on: () => () => {} } });
  /** A refused remote action: zero Local dispatches, zero Cloud peer connections
   * or calls, and zero native IPC or direct transport opens. */
  const untouched = () => {
    expect(nativeInvoke).not.toHaveBeenCalled();
    expect(localRequest).not.toHaveBeenCalled();
    expect(localConnected).not.toHaveBeenCalled();
    expect(localSend).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  };
  return { client, untouched, localRequest, localSend, localCapability, request, send, open, nativeInvoke };
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const base = { id: "m1", source: "browser", timestamp: 1 } as const;
/** Production message shapes (packages/protocol/src/messages.ts). */
function agentMessages(value: string) {
  return [
    { ...base, type: "AGENT_PROMPT", agentId: "codex", sessionId: value, prompt: [{ type: "text", text: "hi" }], startedAt: 1 },
    { ...base, type: "AGENT_PROMPT", agentId: "codex", sessionId: "local-session", executionId: value, prompt: [{ type: "text", text: "hi" }] },
    { ...base, type: "AGENT_CANCEL", agentId: "codex", sessionId: value },
    { ...base, type: "AGENT_CANCEL", agentId: "codex", sessionId: "local-session", chatId: value },
    { ...base, type: "AGENT_PERMISSION_RESPONSE", chatId: value, permissionId: "p", response: { outcome: { outcome: "cancelled" } } },
    { ...base, type: "AGENT_PERMISSION_RESPONSE", executionId: value, permissionId: "p", response: { outcome: { outcome: "cancelled" } } },
  ];
}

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
      for (const message of agentMessages(value)) {
        expect(() => client.send(message as never)).toThrow(REMOTE_UNAVAILABLE_MESSAGE);
        await expect(client.request(message as never)).rejects.toThrow(REMOTE_UNAVAILABLE_MESSAGE);
        await expect(client.requestConnected(message as never)).rejects.toThrow(REMOTE_UNAVAILABLE_MESSAGE);
      }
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

describe("batch envelopes are checked whole before grouping", () => {
  const localRow = { id: "local-chat", folder: "/Users/me/web", updatedAt: 1 };
  const cloudRow = { id: cloudScopedId(cloud, "cloud-chat"), folder: cloudWorkspaceKey(cloud), updatedAt: 1 };
  const batches = (value: string) => [
    { op: "chats.bulkUpsert", params: { chats: [localRow, cloudRow, { ...localRow, id: "c2", parentChatId: value }] } },
    { op: "chats.bulkUpsert", params: { chats: [localRow, { ...localRow, id: "c2", rootChatId: value }] } },
    { op: "chats.bulkUpsert", params: { chats: [cloudRow, { ...cloudRow, id: cloudScopedId(cloud, "c2"), sourceChatId: value }] } },
    { op: "chats.bulkUpsert", params: { chats: [localRow, { ...localRow, id: "c2", folder: value }] } },
    { op: "chats.bulkUpsert", params: { chats: [localRow, { ...localRow, id: "c2", cwd: value }] } },
    { op: "chats.bulkUpsert", params: { chats: [localRow, value] } },
    { op: "chats.bulkUpsert", params: { workspaceId: value, chats: [localRow] } },
    { op: "chats.createChild", params: { chat: localRow, parentChatId: value } },
    { op: "chats.createChild", params: { chat: { ...localRow, rootChatId: value }, parentChatId: "local-parent" } },
    { op: "project.bulkUpsert", params: { projects: [{ repoRoot: "/Users/me/web", name: "web" }, { repoRoot: value, name: "far" }] } },
    { op: "project.bulkUpsert", params: { projects: [{ repoRoot: "/Users/me/web", repoSlug: value }] } },
    { op: "project.upsert", params: { repoRoot: "/Users/me/web", repoSlug: value } },
    { op: "workspace.create", params: { repoRoot: value, baseBranch: "main" } },
    { op: "workspace.adoptExisting", params: { repoRoot: "/Users/me/web", worktreePath: value, branchName: "b" } },
    { op: "workspace.createFromBranch", params: { repoRoot: "/Users/me/web", repoSlug: value, branchName: "b" } },
    { op: "workspace.reassignLocalOrganization", params: { fromOrganizationId: value, toOrganizationId: null } },
  ];

  it.each(REMOTE_VALUES)("refuses every batch carrying %s without dispatching any part", async value => {
    const { client, untouched } = setup();
    try {
      for (const batch of batches(value)) {
        const message = { type: "WORKSPACE_REQUEST", ...batch };
        await expect(client.request(message as never)).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
        await expect(client.requestConnected(message as never)).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
        expect(() => client.send(message as never)).toThrow(REMOTE_UNAVAILABLE_MESSAGE);
      }
      untouched();
    } finally { client.dispose(); }
  });

  it("still saves independent Local and Cloud rows to their own owners", async () => {
    const { client, localRequest, request, open } = setup();
    localRequest.mockResolvedValue({ type: "WORKSPACE_RESPONSE", op: "chats.bulkUpsert", result: { ok: true } } as unknown as BridgeMessage);
    try {
      await client.request({ type: "WORKSPACE_REQUEST", op: "chats.bulkUpsert", params: { chats: [localRow, cloudRow] } } as never);
      expect(localRequest).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ op: "chats.bulkUpsert",
        params: { chats: [localRow], localTranscript: true } }), 5000);
      expect(open).toHaveBeenCalledTimes(1);
      const writes = request.mock.calls.filter(([message]) => message.op === "chats.bulkUpsert");
      expect(writes).toEqual([[expect.objectContaining({
        params: { chats: [{ id: "cloud-chat", folder: "/workspace/repo", updatedAt: 1 }] },
      }), 5000]]);
      for (const [message] of request.mock.calls) expect(message).not.toHaveProperty("params.localTranscript");
    } finally { client.dispose(); }
  });
});

describe("Local metadata for navigation drops remote rows", () => {
  it.each(["project.list", "workspace.list", "chats.list"] as const)("filters %s", async op => {
    const { client, localRequest } = setup();
    localRequest.mockResolvedValue({ type: "WORKSPACE_RESPONSE", op, result: {
      projects: [{ repoRoot: "/Users/me/web", name: "web" }, { repoRoot: remoteKey, name: "far" }],
      workspaces: [{ id: "w1", path: "/Users/me/web" }, { id: "w2", path: `${remoteKey}/x` }],
      chats: [{ id: "c1", folder: "/Users/me/web" }, { id: "c2", folder: "/Users/me/web", parentChatId: remoteChat }],
      chatDeletions: ["old", remoteChat],
    } } as unknown as BridgeMessage);
    try {
      const response = await client.requestLocalMetadata(op) as unknown as { result: Record<string, unknown[]> };
      expect(response.result).toEqual({
        projects: [{ repoRoot: "/Users/me/web", name: "web" }],
        workspaces: [{ id: "w1", path: "/Users/me/web" }],
        chats: [{ id: "c1", folder: "/Users/me/web" }],
        chatDeletions: ["old"],
      });
      const listed = await client.request({ type: "WORKSPACE_REQUEST", op: "project.list" } as never) as unknown as { result: Record<string, unknown[]> };
      expect(listed.result.projects).toEqual([{ repoRoot: "/Users/me/web", name: "web" }]);
    } finally { client.dispose(); }
  });
});

describe("legacy organization-local workspaces keep Local routing", () => {
  // Organization-local workspaces live in the Local engine under ordinary paths;
  // the organization is metadata, never a runtime selector.
  const ORG = "11111111-1111-4111-8111-111111111111";
  it.each([
    { type: "WORKSPACE_REQUEST", op: "workspace.createFromBranch", params: { repoRoot: "/Users/me/web", repoSlug: "acme/web", organizationId: ORG, branchName: "b" } },
    { type: "WORKSPACE_REQUEST", op: "workspace.reassignLocalOrganization", params: { fromOrganizationId: ORG, toOrganizationId: null } },
    { type: "WORKSPACE_REQUEST", op: "project.bulkUpsert", params: { projects: [{ repoRoot: "/Users/me/web", repoSlug: "acme/web", name: "web" }] } },
    { type: "WORKSPACE_REQUEST", op: "chats.createChild", params: { chat: { id: "c2", folder: "/Users/me/web" }, parentChatId: "c1" } },
    { ...base, type: "AGENT_PROMPT", agentId: "codex", sessionId: "local-session", prompt: [{ type: "text", text: "hi" }] },
  ])("routes $op$type to the Local engine", async message => {
    const { client, localRequest, localSend, request, open, nativeInvoke } = setup();
    localRequest.mockResolvedValue({ type: "WORKSPACE_RESPONSE", op: "x", result: {} } as unknown as BridgeMessage);
    localSend.mockImplementation(() => {});
    try {
      await client.request(message as never);
      expect(localRequest).toHaveBeenCalledTimes(1);
      client.send(message as never);
      expect(localSend).toHaveBeenCalledTimes(1);
      expect(open).not.toHaveBeenCalled();
      expect(request).not.toHaveBeenCalled();
      expect(nativeInvoke).not.toHaveBeenCalled();
    } finally { client.dispose(); }
  });
});

describe("host paths naming a remote host never reach the Local folder picker", () => {
  it.each([remoteKey, `${remoteKey}/src`, remoteChat])("refuses fs.listDir, workspace.locate and working-directory checks for %s", async value => {
    const { client, untouched } = setup();
    try {
      await expect(bridgeListDir(client, value)).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
      await expect(bridgeWorkspaceLocate(client, { workspaceId: "w1", path: value })).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
      await expect(bridgeMcpValidateWorkingDirectory(client, value)).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
      untouched();
    } finally { client.dispose(); }
  });

  it("still lists Local folders and reads a workspace file whose name starts with remote:", async () => {
    const { client, localRequest, open } = setup();
    localRequest.mockImplementation(async message => ({ type: "WORKSPACE_RESPONSE", op: (message as { op?: string }).op, result: { path: "/Users/me", parent: "/Users", entries: [] } }) as unknown as BridgeMessage);
    try {
      expect(await bridgeListDir(client, "/Users/me")).toMatchObject({ path: "/Users/me" });
      await bridgeWorkspaceLocate(client, { workspaceId: "w1", path: "/Users/me/web" });
      await bridgeFileRead(client, "w1", "remote:notes.md");
      expect(localRequest).toHaveBeenCalledTimes(3);
      expect(localRequest.mock.calls[2]![0]).toMatchObject({ op: "file.read", params: { path: "remote:notes.md" } });
      expect(open).not.toHaveBeenCalled();
    } finally { client.dispose(); }
  });
});

describe("Cloud replies cannot smuggle a remote identity", () => {
  const scope = { ...cloud, root: "/workspace/repo", engineWorkspaceId: "local-main" };
  const wrapped = `cloud:${cloud.organizationId}:${cloud.workspaceId}:${encodeURIComponent(remoteChat)}`;

  it.each([
    { type: "AGENT_SESSION_UPDATE", sessionId: remoteChat },
    { type: "AGENT_SESSION_UPDATE", chatId: remoteChat },
    { type: "AGENT_PERMISSION_REQUEST", request: { chatId: remoteChat } },
    { type: "WORKSPACE_RESPONSE", op: "chats.list", result: { chats: [{ id: remoteChat, folder: "/workspace/repo" }] } },
    { type: "WORKSPACE_RESPONSE", op: "chats.list", result: { chats: [{ id: "c1", folder: remoteKey }] } },
    { type: "WORKSPACE_RESPONSE", op: "chats.list", result: { chatDeletions: [remoteChat] } },
    { type: "WORKSPACE_RESPONSE", op: "messages.reset", result: { messageResets: [remoteChat] } },
    { type: "DB_CHANGED", chatIds: [remoteChat] },
  ])("refuses an incoming $type before scoping it as Cloud", message => {
    expect(() => cloudIncoming(scope, message)).toThrow(REMOTE_UNAVAILABLE_MESSAGE);
  });

  it("refuses a Cloud id that decodes into a remote one, in and out, before any peer", async () => {
    expect(() => cloudScopedId(cloud, remoteChat)).toThrow(REMOTE_UNAVAILABLE_MESSAGE);
    expect(() => cloudOutgoing(scope, { type: "AGENT_CANCEL", sessionId: wrapped })).toThrow(REMOTE_UNAVAILABLE_MESSAGE);
    expect(() => cloudRequestTarget({ params: { chatId: wrapped } })).toThrow(REMOTE_UNAVAILABLE_MESSAGE);
    const { client, untouched } = setup();
    try {
      await expect(client.request({ type: "WORKSPACE_REQUEST", op: "chats.delete", params: { id: wrapped } } as never)).rejects.toMatchObject({ code: "REMOTE_UNAVAILABLE" });
      expect(() => client.send({ ...base, type: "AGENT_CANCEL", agentId: "codex", sessionId: wrapped } as never)).toThrow(REMOTE_UNAVAILABLE_MESSAGE);
      untouched();
    } finally { client.dispose(); }
  });

  it("round-trips an ordinary Cloud chat and leaves message content opaque", () => {
    const content = { type: "text", text: `see ${remoteKey} and ${remoteChat}` };
    const incoming = cloudIncoming(scope, { type: "AGENT_SESSION_UPDATE", sessionId: "chat-1", update: { content } });
    expect(incoming.sessionId).toBe(cloudScopedId(cloud, "chat-1"));
    expect(incoming.update).toEqual({ content });
    expect(cloudOutgoing(scope, { type: "AGENT_CANCEL", sessionId: incoming.sessionId }).sessionId).toBe("chat-1");
  });
});

describe("remote rows are dropped by placement and owner identities too", () => {
  it.each([
    { id: "w2", path: "/Users/me/far", placement: "remote" },
    { id: "w2", path: "/Users/me/far", repoSlug: remoteKey },
    { id: "w2", path: "/Users/me/far", parentWorkspaceId: remoteKey },
    { id: "w2", path: "/Users/me/far", worktreePath: `${remoteKey}/x` },
  ])("drops %o from a Local workspace list", async row => {
    const { client, localRequest } = setup();
    localRequest.mockResolvedValue({ type: "WORKSPACE_RESPONSE", op: "workspace.list", result: {
      workspaces: [{ id: "w1", path: "/Users/me/web", placement: "local" }, row],
    } } as unknown as BridgeMessage);
    try {
      const listed = await client.request({ type: "WORKSPACE_REQUEST", op: "workspace.list" } as never) as unknown as { result: Record<string, unknown[]> };
      expect(listed.result.workspaces).toEqual([{ id: "w1", path: "/Users/me/web", placement: "local" }]);
      const metadata = await client.requestLocalMetadata("workspace.list") as unknown as { result: Record<string, unknown[]> };
      expect(metadata.result.workspaces).toEqual([{ id: "w1", path: "/Users/me/web", placement: "local" }]);
    } finally { client.dispose(); }
  });
});
