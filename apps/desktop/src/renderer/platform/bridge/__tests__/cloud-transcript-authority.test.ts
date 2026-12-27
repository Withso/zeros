import { afterEach, expect, it, vi } from "vitest";
import * as shared from "@zeros/protocol/workspace-client";
import { windowMessagesSnapshot, windowOlderMessages } from "@/renderer/features/agent/agent-history-client";
import * as team from "@/renderer/features/team/team-store";
import { acceptCloudWorkspaceDocument, clearCloudWorkspaceCatalog } from "@/renderer/state/cloud-workspace-catalog";
import * as api from "../../cloud-workspaces";
import * as registration from "../../local-commands";
import { chatKeyFor, chatSender, clearChatSenders } from "../../chat-senders";
import { clearWorkspaceAccessEnded, registerAccessAccountScope, reportWorkspaceAccessEnded } from "../../team-sharing-registry";
import { cloudV2Document, type CloudV2Workspace } from "../../cloud-v2";
import { desktopCloudHistory } from "../cloud-transcript-authority";
import { setActiveBridge } from "../active-bridge";
import { cloudScopedId } from "../cloud-workspace-key";
import { WorkspaceRuntimeClient, type CloudPeer } from "../workspace-runtime-client";

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const target = { organizationId: uuid(1), workspaceId: uuid(2) };
const root = "/home/user/owner/test", chatId = cloudScopedId(target, "chat");
const owner = { accountId: uuid(3), deviceId: uuid(4), projectId: uuid(5), repositoryId: "9876",
  ownerId: target.organizationId, workspaceId: target.workspaceId, accessRevision: "a".repeat(64) };
let client: WorkspaceRuntimeClient;
afterEach(() => {
  setActiveBridge(null);
  client?.dispose();
  clearChatSenders();
  clearCloudWorkspaceCatalog();
  vi.restoreAllMocks();
});

function install(role: "personal" | "creator" | "member") {
  const personal = role === "personal";
  const creator = role === "member" ? uuid(6) : owner.accountId;
  const receipt = { ...owner, owner: personal ? "personal" : "organization" };
  const membership = { id: owner.ownerId, isPersonal: personal, role: "member", seat: "pro" };
  vi.spyOn(team, "getTeamStoreState").mockReturnValue({ status: "ready", me: {
    user: { id: owner.accountId }, organizations: [membership],
  } } as ReturnType<typeof team.getTeamStoreState>);
  const doc = cloudV2Document({
    id: target.workspaceId, organizationId: target.organizationId, name: "Test", state: "stopped", capabilities: { design: false, browser: false, simulators: false }, creatorUserId: creator,
    repository: "owner/test", baseBranch: "main", project: { id: owner.projectId, name: "Test" },
    github: { repositoryId: owner.repositoryId, branch: "main", baseBranch: "main", headSha: null, prNumber: null, prState: null, prUrl: null },
    createdAt: "2026-09-26T00:00:00Z", updatedAt: "2026-09-26T00:00:00Z", archivedAt: null,
    ...(!personal && { teamSharing: 1, createdByUserId: creator, viewerRole: role, readOnly: role === "member", canManage: role === "creator",
      following: false, pinned: false }),
  } as CloudV2Workspace);
  acceptCloudWorkspaceDocument(doc);
  const headers = { "X-Zeros-Device-Id": owner.deviceId, "X-Zeros-Device-Registration": uuid(7), "X-Zeros-Device-Instance": uuid(8) };
  vi.spyOn(registration, "localCommandDevice").mockResolvedValue({ deviceId: owner.deviceId, headers });
  const list = { chats: [{ id: "chat", folder: root }], chatDeletions: [] as string[], transcriptOwner: receipt };
  const reply = (result: unknown) => ({ result, workspace: { id: target.workspaceId, organizationId: target.organizationId } });
  const history = vi.spyOn(api, "cloudAccountRequest").mockImplementation(async (_path, _schema, input) => {
    const op = (input?.body as { op: string }).op;
    if (op === "chats.list") return reply(list);
    const id = op === "messages.windowOlder" ? "first" : "last";
    return reply({ senders: { [id]: { userId: creator } }, messages: [{ msgId: id, createdAt: 1, kind: "text", payload: JSON.stringify({ id, createdAt: 1, kind: "text", role: "user", text: id }) }] });
  });
  const open = vi.fn(async (): Promise<CloudPeer> => { throw new Error("unexpected admission"); });
  client = new WorkspaceRuntimeClient({ open, workspaces: () => [], historyRoot: () => root, ...desktopCloudHistory });
  setActiveBridge(client);
  return { history, receipt, open, list, membership, doc, headers, reply, reader: vi.spyOn(shared, "openWorkspaceReader") };
}

it.each(["personal", "creator", "member"] as const)("reads a stopped %s workspace through its authenticated mirror list", async role => {
  const { history, receipt, open, reader, headers } = install(role);
  await client.warmHistoryWorkspace(target);
  expect((await windowMessagesSnapshot(chatId, 2)).messages[0]?.id).toBe("last");
  expect((await windowOlderMessages(chatId, 2, "last"))[0]?.id).toBe("first");
  expect(reader.mock.calls.map(call => call[1])).toEqual([1, 2].map(() => ({ ...receipt, placement: "cloud", chatId: "chat" })));
  expect(history.mock.calls.map(call => call[2]?.body)).toEqual([
    { op: "chats.list", params: { transcript: true } }, { op: "messages.window", params: { chatId: "chat", limit: 2 } },
    { op: "messages.windowOlder", params: { chatId: "chat", beforeMsgId: "last", limit: 2 } },
  ]);
  expect(history.mock.calls[0]?.[3]?.deviceHeaders).toEqual(headers);
  expect(chatSender(chatKeyFor(target, "chat"), "last")).toBe(role === "member" ? uuid(6) : receipt.accountId);
  expect(open).not.toHaveBeenCalled();
});

it.each(["hold", "project", "removed then restored", "access ended then restored", "login"])(
  "drops a held reply across %s and never retries on Local or a worker", async change => {
    const { history, doc, open, membership, reply } = install("member");
    await client.warmHistoryWorkspace(target);
    let deliver!: () => void;
    history.mockImplementationOnce(async () => new Promise(resolve => {
      deliver = () => resolve(reply({ messages: [], senders: { held: { userId: uuid(10) } } }));
    }));
    const pending = windowMessagesSnapshot(chatId, 1);
    const rejected = expect(pending).rejects.toThrow();
    const stopped = vi.fn();
    void pending.catch(stopped);
    await vi.waitFor(() => expect(deliver).toBeTypeOf("function"));
    if (change === "hold") membership.seat = "hold";
    if (change === "project") acceptCloudWorkspaceDocument({ ...doc, version: doc.version + 1, project: { ...doc.project!, id: uuid(10) } });
    if (change === "removed then restored") {
      clearCloudWorkspaceCatalog();
      acceptCloudWorkspaceDocument(doc);
    }
    if (change === "access ended then restored") {
      registerAccessAccountScope(() => owner.accountId);
      reportWorkspaceAccessEnded(target);
      clearWorkspaceAccessEnded(target);
      registerAccessAccountScope(() => null);
      await vi.waitFor(() => expect(stopped).toHaveBeenCalledOnce());
    }
    if (change === "login") client.clearCloudConnections();
    deliver();
    await rejected;
    await new Promise(resolve => setImmediate(resolve));
    expect(chatSender(chatKeyFor(target, "chat"), "held")).toBeUndefined();
    expect(open).not.toHaveBeenCalled();
    expect(history).toHaveBeenCalledTimes(2);
  });

it.each(["accountId", "deviceId", "ownerId", "workspaceId", "projectId", "repositoryId"] as const)(
  "never accepts another %s from the mirror", async field => {
    const { receipt, reader, open } = install("creator");
    receipt[field] = uuid(9);
    await expect(client.warmHistoryWorkspace(target)).rejects.toThrow();
    expect(reader).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });

it("reads back through more pages than it keeps, without losing the chat list that allows it", async () => {
  const { history, list, reply, open } = install("creator");
  history.mockImplementation((async (_path: unknown, _schema: unknown, input: { body: { op: string; params: { beforeMsgId?: string } } }) => {
    if (input.body.op === "chats.list") return reply(list);
    const id = `m${Number(input.body.params.beforeMsgId?.slice(1) ?? 101) - 1}`;
    return reply({ messages: [{ msgId: id, createdAt: 1, kind: "text", payload: JSON.stringify({ id, createdAt: 1, kind: "text", role: "agent", text: id }) }] });
  }) as never);
  await client.warmHistoryWorkspace(target);
  let oldest = (await windowMessagesSnapshot(chatId, 1)).messages[0]!.id;
  for (let page = 0; page < 99; page++) oldest = (await windowOlderMessages(chatId, 1, oldest))[0]!.id;
  expect(oldest).toBe("m1");
  expect(open).not.toHaveBeenCalled();
});

it("keeps native compatibility for an older mirror without a binding", async () => {
  const { history, reader, open, reply } = install("personal");
  history.mockResolvedValueOnce(reply({ chats: [{ id: "chat", folder: root }] }));
  await client.warmHistoryWorkspace(target);
  expect((await windowMessagesSnapshot(chatId, 2)).messages[0]?.id).toBe("last");
  expect(reader).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();
});

it("keeps a nonportable native chat ID readable alongside managed conversations", async () => {
  const { list, history, reader, open } = install("creator");
  list.chats.push({ id: "old/chat", folder: root });
  await client.warmHistoryWorkspace(target);
  expect((await windowMessagesSnapshot(cloudScopedId(target, "old/chat"), 1)).messages[0]?.id).toBe("last");
  expect(reader).not.toHaveBeenCalled();
  expect(history.mock.calls.at(-1)?.[2]?.body).toMatchObject({ params: { chatId: "old/chat" } });
  expect(open).not.toHaveBeenCalled();
});

it("does not request a scope from a missing registration or assign another device's proof", async () => {
  const { history, reader, open } = install("creator");
  vi.mocked(registration.localCommandDevice).mockResolvedValue(null);
  await client.warmHistoryWorkspace(target);
  expect((await windowMessagesSnapshot(chatId, 1)).messages[0]?.id).toBe("last");
  expect(history.mock.calls[0]?.[2]?.body).toEqual({ op: "chats.list", params: {} });
  expect(reader).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();
});

it("shares the bound worker page, ignoring a conflicting worker owner without another admission", async () => {
  const { receipt, open, reader, history } = install("creator");
  const row = { msgId: "live", createdAt: 2, kind: "text",
    payload: JSON.stringify({ id: "live", role: "user", kind: "text", text: "live", createdAt: 2 }) };
  const request = vi.fn(async ({ op }: { op: string }) => ({
    type: "WORKSPACE_RESPONSE", op, result: op === "chats.list"
      ? { chats: [{ id: "chat", folder: root }], transcriptOwner: { ...receipt, accountId: uuid(30) } }
      : { messages: [row] },
  }));
  open.mockResolvedValue({
    client: { request, status: "connected", on: () => () => {}, onStatusChange: () => () => {} },
    scope: { ...target, engineWorkspaceId: target.workspaceId, root }, release() {},
  } as unknown as CloudPeer);
  await client.warmHistoryWorkspace(target);
  await client.warmWorkspace(target);
  const pages = await Promise.all([windowMessagesSnapshot(chatId, 2), windowMessagesSnapshot(chatId, 2)]);
  expect(pages.map(page => [page.source, page.messages[0]?.id])).toEqual([["worker", "live"], ["worker", "live"]]);
  expect(reader.mock.calls.map(call => call[1])).toEqual([1, 2].map(() => ({ ...receipt, placement: "cloud", chatId: "chat" })));
  expect(request.mock.calls.filter(([msg]) => msg.op === "chats.list")).toHaveLength(1);
  expect(request.mock.calls.filter(([msg]) => msg.op === "messages.window")).toHaveLength(1);
  expect(open).toHaveBeenCalledOnce();
  expect(history).toHaveBeenCalledOnce();
});
