import { readFileSync } from "node:fs";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import ts from "typescript";
import { afterEach, expect, it, vi } from "vitest";
import type { CloudV2WorkerFrame } from "@zeros/protocol/cloud-v2-relay";
import { CloudWorker } from "../../../../../cloud-worker/src/worker";
import { CLIENT_A, FakeDriver, FakeRelay, browserFrame, config } from "../../../../../cloud-worker/src/__tests__/worker-fixtures";
import type { CloudWorkspaceDocument } from "../../platform/cloud-workspace-contract";

const io = vi.hoisted(() => {
  const storage = new Map<string, string>();
  const localStorage = { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => { storage.set(key, value); },
    removeItem: (key: string) => { storage.delete(key); }, get length() { return storage.size; }, key: (at: number) => [...storage.keys()][at] ?? null };
  vi.stubGlobal("localStorage", localStorage);
  vi.stubGlobal("window", { setTimeout: () => 0, clearTimeout: () => {}, addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => true, localStorage });
  return { lifecycle: vi.fn() };
});
vi.mock("../../features/team/control-plane", async original => ({
  ...await original<typeof import("../../features/team/control-plane")>(), CONTROL_PLANE_URL: "https://api.example.test", controlPlane: { me: vi.fn() },
}));
vi.mock("../../features/team/team-sync", () => ({ requestTeamResync: vi.fn() }));
vi.mock("../../platform/cloud-workspaces", async original => ({
  ...await original<typeof import("../../platform/cloud-workspaces")>(), changeCloudWorkspaceLifecycle: io.lifecycle,
}));

import { installAccountPresentationIdentity } from "../account-presentation";
import { acceptCloudWorkspaceDocument, canReadCloudWorkspace, clearCloudWorkspaceCatalog, cloudCatalogGeneration, cloudWorkspaceDocument, manageCloudWorkspace } from "../cloud-workspace-catalog";
import { useWorkspaceStore, type ChatThread } from "../store";
import { persistWorkspaceChatCache } from "../cloud-chat-cache";
import { accountPresentationGeneration } from "../../platform/account-presentation-cache";
import { CHATS_BACKUP_KEY, CHATS_STORAGE_KEY, CHATS_TOMBSTONE_KEY } from "../chats-local-cache";
import { ChatEngineMirror } from "../chat-engine-mirror";
import { dbDeleteChat } from "../../features/agent/agent-history-client";
import { RuntimeClient } from "../../platform/bridge/ws-client";
import { WorkspaceRuntimeClient, type CloudPeer } from "../../platform/bridge/workspace-runtime-client";
import { setActiveBridge } from "../../platform/bridge/active-bridge";
import { cloudScopedId, cloudWorkspaceKey } from "../../platform/bridge/cloud-workspace-key";

// One desktop with its real sign-in, catalog, chat cache, list and client, against a real in-process cloud worker.
// The comparison of the list is the app's own effect.
const file = new URL("../../app-shell.tsx", import.meta.url);
const ast = ts.createSourceFile(file.pathname, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let effect = "";
(function visit(node: ts.Node): void {
  if (ts.isCallExpression(node) && node.expression.getText(ast) === "useEffect" && node.arguments[0]!.getText(ast).includes("mirror.removed(prior)"))
    effect = node.arguments[0]!.getText(ast);
  ts.forEachChild(node, visit);
})(ast);
expect(effect).not.toBe("");
const effectCode = ts.transpileModule(`globalThis.compare = ${effect};`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

const user = { sub: "account-a", email: "a@example.test", name: null, provider: "workos" as const, sessionId: "first-sign-in" };
const target = { organizationId: config.workspace.organizationId, workspaceId: config.workspace.id };
const folder = cloudWorkspaceKey(target);
const workspace: CloudWorkspaceDocument = {
  id: target.workspaceId, organizationId: target.organizationId, teamId: target.organizationId, createdBy: target.organizationId,
  name: "Workspace", placement: "cloud", status: "ready", version: 1, error: null, deletedAt: null,
  createdAt: "2026-10-22T00:00:00Z", updatedAt: "2026-10-22T00:00:00Z",
  capabilities: { canWrite: true, canStart: true, canManage: true, startUnavailableReason: null },
  repository: { forge: "github.com", owner: "example", name: "fixture", revision: "main" },
  generation: { number: 1, architecture: "x86_64", resources: { cpuMillicores: 2000, memoryMiB: 4096, storageMiB: 20480 }, observedState: "running", lastObservedAt: null },
};
const thread = (id: string, at: string, title: string): ChatThread => ({ id, folder: at, title, agentId: "codex", agentName: "Codex", model: null,
  effort: "high", permissionMode: "auto", createdAt: 1, updatedAt: 1 });

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  installAccountPresentationIdentity(null);
  setActiveBridge(null);
  clearCloudWorkspaceCatalog();
  useWorkspaceStore.setState(useWorkspaceStore.getInitialState());
  vi.restoreAllMocks(); io.lifecycle.mockReset();
});

async function desktop(count: number, title = "Fix the header") {
  const directory = await mkdtemp(join(tmpdir(), "cloud-chats-leaving-")), root = join(directory, "checkout");
  await mkdir(root);
  const replies = new Map<string, (frame: Record<string, any>) => void>();
  const relay = new class extends FakeRelay {
    override async send(frame: CloudV2WorkerFrame) {
      if (frame.t === "frame") replies.get(String((frame.frame as { requestId?: string }).requestId))?.(structuredClone(frame.frame) as Record<string, any>);
      return true;
    }
  }();
  const worker = new CloudWorker({ directory, transport: relay, prepareCheckout: async () => {}, drivers: { codex: () => new FakeDriver() } });
  cleanups.push(async () => { await worker.dispose(); await rm(directory, { recursive: true, force: true }); });
  worker.start();
  await relay.receive({ ...config, workspace: { ...config.workspace, checkoutPath: root } });
  await relay.receive({ t: "open", clientId: CLIENT_A });
  const request = async ({ type, ...fields }: Record<string, any>) => {
    const frame = browserFrame(type, fields);
    const reply = new Promise<Record<string, any>>(resolve => replies.set(frame.id, resolve));
    await relay.request(CLIENT_A, frame);
    return reply;
  };
  const ask = async (op: string, params: Record<string, unknown> = {}) => (await request({ type: "WORKSPACE_REQUEST", op, params })).result;
  const ids = Array.from({ length: count }, (_, index) => `chat-${String(index).padStart(4, "0")}`);
  await ask("chats.bulkUpsert", { chats: ids.map(id => ({ id, folder: root, agentId: "codex", title, effort: "high", createdAt: 1, updatedAt: 1 })) });
  await ask("messages.import", { chatId: ids[0], messages: [{ msgId: "m", kind: "text", createdAt: 1,
    payload: JSON.stringify({ id: "m", kind: "text", role: "user", text: "The oldest message", createdAt: 1 }) }] });

  const deletes: string[] = [];
  const noteDelete = (frame: Record<string, any>) => { if (String(frame.op).startsWith("chats.delete")) deletes.push(frame.params.id); };
  vi.spyOn(RuntimeClient.prototype, "request").mockImplementation(async frame => {
    noteDelete(frame as Record<string, any>);
    throw new Error("Local engine is not running");
  });
  const client = new WorkspaceRuntimeClient({
    open: async () => ({ client: { status: "connected", lastRejection: null, on: () => () => {}, onStatusChange: () => () => {},
      request: async (frame: Record<string, any>) => { noteDelete(frame); return request(frame); } },
      scope: { ...target, engineWorkspaceId: target.workspaceId, root }, release: () => {} }) as unknown as CloudPeer,
    workspaces: () => [],
    canAccess: scope => canReadCloudWorkspace(cloudWorkspaceDocument(scope)),
    identity: scope => `${cloudCatalogGeneration()}:${cloudWorkspaceDocument(scope)?.generation.number ?? "unknown"}`,
  });
  cleanups.push(() => client.dispose());
  setActiveBridge(client);
  installAccountPresentationIdentity(user);
  acceptCloudWorkspaceDocument(workspace);
  const store = useWorkspaceStore.getState();
  store.dispatch({ type: "MERGE_CHATS", chats: [thread("local", "/local", "Local"), ...ids.map(id => thread(cloudScopedId(target, id), folder, title))] });

  const mirror = new ChatEngineMirror({ persist: async () => {}, hasPendingEdit: () => false, canSyncCloud: () => true,
    metrics: { pushed: () => {} }, warn: () => {} });
  const refs = { prevChatsRef: { current: null }, prevChatsLengthRef: { current: null }, tombstoneTimerRef: { current: null } };
  /** React compares the list once per step, after everything that happened in it. */
  const compare = async () => {
    const { chats, activeChatId } = useWorkspaceStore.getState();
    const context = vm.createContext({ ...refs, mirror, chats, activeChatId, accountPresentationGeneration, cacheGeneration: accountPresentationGeneration(),
      persistWorkspaceChatCache, CHATS_STORAGE_KEY, CHATS_BACKUP_KEY, CHATS_TOMBSTONE_KEY, setSetting: () => {}, window });
    vm.runInContext(effectCode, context);
    (context.compare as () => void)();
    await new Promise(resolve => setTimeout(resolve));
  };
  await compare();
  return {
    client, mirror, deletes, compare, chatId: (index: number) => cloudScopedId(target, ids[index]!),
    shown: () => useWorkspaceStore.getState().chats.filter(chat => chat.folder === folder).length,
    onMachine: async () => (await ask("chats.list")).chats.length as number,
    messages: async () => (await ask("messages.window", { chatId: ids[0] })).messages.length as number,
  };
}

it.each([
  ["more chats than the saved list holds", 600, "Fix the header"],
  ["chats that are together too large for the saved list", 300, "A long title. ".repeat(120)],
])("keeps them when the same account signs in again with %s", async (_name, count, title) => {
  const d = await desktop(count, title);
  installAccountPresentationIdentity({ ...user, sessionId: "second-sign-in" });
  expect(d.shown()).toBeLessThan(count);
  await d.compare();
  expect(d.deletes).toEqual([]);
  expect(await d.onMachine()).toBe(count);
  expect(await d.messages()).toBe(1);

  // The next list from the machine shows all of them again.
  const { type: _type, result } = await d.client.request({ type: "WORKSPACE_REQUEST", op: "chats.list", params: { folder } } as never) as Record<string, any>;
  const { chats } = d.mirror.reconcile(useWorkspaceStore.getState().chats, { ...result, confirmedCloudWorkspaces: [folder], confirmedLocalChats: false });
  expect(chats.filter(chat => chat.folder === folder)).toHaveLength(count);
});

it("keeps them when their workspace is missing from an incomplete list, and when another account signs in", async () => {
  const d = await desktop(3);
  useWorkspaceStore.getState().dispatch({ type: "PRUNE_CLOUD_WORKSPACES", folders: [folder] });
  await d.compare();
  expect(d.shown()).toBe(0);
  installAccountPresentationIdentity({ ...user, sub: "account-b", sessionId: "other-sign-in" });
  await d.compare();
  expect(d.deletes).toEqual([]);
  expect(await d.onMachine()).toBe(3);
});

it("keeps a Local chat and a chat of another computer that leave the list", async () => {
  const d = await desktop(1);
  const { dispatch } = useWorkspaceStore.getState();
  dispatch({ type: "MERGE_CHATS", chats: [thread("chat-1", "remote://host-1/ws-1", "Remote")] });
  await d.compare();
  dispatch({ type: "DELETE_CHAT", id: "local" });
  dispatch({ type: "DELETE_CHAT", id: "chat-1" });
  await d.compare();
  expect(useWorkspaceStore.getState().chats.map(chat => chat.id)).toEqual([d.chatId(0)]);
  expect(d.deletes).toEqual([]);
});

it("deletes the chat of an unused tab that a person closes, and no other", async () => {
  const d = await desktop(3);
  useWorkspaceStore.getState().dispatch({ type: "DELETE_CHAT", id: d.chatId(2) });
  await dbDeleteChat(d.chatId(2));
  await d.compare();
  expect(d.deletes).toEqual(["chat-0002"]);
  expect(await d.onMachine()).toBe(2);
  expect(await d.messages()).toBe(1);
});

it("deletes a workspace as a whole, without a request for each chat", async () => {
  const d = await desktop(3);
  io.lifecycle.mockResolvedValue({ ...workspace, status: "deleting", version: 2 });
  await manageCloudWorkspace(target, "delete");
  expect(io.lifecycle).toHaveBeenCalledExactlyOnceWith(target, "delete", expect.any(String));
  expect(canReadCloudWorkspace(cloudWorkspaceDocument(target))).toBe(false);
  useWorkspaceStore.getState().dispatch({ type: "PRUNE_CLOUD_WORKSPACES", folders: [folder] });
  await d.compare();
  expect(d.shown()).toBe(0);
  expect(d.deletes).toEqual([]);
});
