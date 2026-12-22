import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { closeZerosDb, openZerosDb, setZerosDbPathForTesting } from "../../db";
import { setChatWorkspaceResolver, upsertChat } from "../../db/chats";
import { upsertChatMessagesBulk } from "../../db/messages";
import { projectForRoot, removeRepoByRoot, upsertRepoByRoot } from "../../db/projects";
import { getWorkspaceByPath, insertWorkspace, setWorkspaceRemoteRestricted, updateWorkspace } from "../../git/state";
import { CredentialTripwire } from "../credential-tripwire";
import { MacWorkspaces, type ProjectSelection } from "../mac-workspaces";

let root: string;
let selected: ProjectSelection | null;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "z-mac-"));
  setZerosDbPathForTesting(join(root, "zeros.db"));
  setChatWorkspaceResolver(folder => getWorkspaceByPath(folder)?.id ?? null);
  selected = null;
});
afterEach(() => {
  vi.useRealTimers();
  setChatWorkspaceResolver(null);
  closeZerosDb();
  setZerosDbPathForTesting(null);
  rmSync(root, { force: true, recursive: true });
});

function local(name: string, owner: string | null = null, placement: "local" | "cloud" = "local") {
  const id = "ws_123abc-" + name, repoRoot = join(root, name), folder = join(root, id), canonicalId = randomUUID();
  upsertRepoByRoot({ repoRoot });
  const repositoryId = projectForRoot(repoRoot)!.canonicalId;
  insertWorkspace({ id, canonicalId, repoRoot, repoSlug: name, path: folder, organizationId: owner, placement, agentId: "opencode",
    branch: "work", baseBranch: "main", status: "in-progress", archivedAt: null, createdAt: 1, prNumber: null, prState: null,
    prUrl: null, stashRef: null, lastActiveAt: null });
  const chat = { id: "chat-existing-" + name, folder, agentId: "opencode", model: null, agentName: "OpenCode", title: "Existing",
    effort: "medium", fast: false, permissionMode: "default", lastModeId: null, prePlanModeId: null, additionalDirectories: [],
    createdAt: 1, updatedAt: 2, sessionId: null, pinned: false, archived: false, sourceChatId: null, kind: null };
  upsertChat(chat);
  upsertChat({ ...chat, id: chat.id + "-terminal", kind: "terminal" });
  const write = (text: string) => upsertChatMessagesBulk(chat.id, [{
    kind: "text", msgId: "message", createdAt: 1, payload: JSON.stringify({ id: "message", createdAt: 1, kind: "text", role: "agent", text }),
  }]);
  write(name);
  return { id, repositoryId, canonicalId, repoRoot, chat, write };
}

const catalog = () => new MacWorkspaces(() => selected, new CredentialTripwire());

it("only projects the owner's selected, live personal workspaces, including future ones for All", async () => {
  const a = local("a"), b = local("b"), organization = local("org", randomUUID()), cloud = local("cloud", randomUUID(), "cloud");
  const mac = catalog();
  expect(mac.bindings()).toEqual([]);
  selected = new Set([a.repositoryId, organization.repositoryId, cloud.repositoryId]);
  expect(mac.bindings()).toEqual([{ workspaceId: a.canonicalId, nativeWorkspaceId: a.id, repositoryId: a.repositoryId }]);
  expect(await mac.getWorkspace(b.id)).toBeNull();
  expect(await mac.getWorkspace(a.id, b.repositoryId)).toBeNull();
  expect(await mac.listChats(organization.id)).toEqual([]);
  selected = "all";
  const c = local("later");
  expect(mac.bindings().map(item => item.nativeWorkspaceId).sort()).toEqual([a.id, b.id, c.id]);
  removeRepoByRoot(a.repoRoot);
  expect(await mac.getWorkspace(a.id)).toBeNull();
  expect(await mac.listChats(cloud.id)).toEqual([]);
});

it("maps an existing Local chat to one stable public id and stops history on removal without writing Local", async () => {
  vi.useFakeTimers();
  const a = local("a"), b = local("b");
  selected = new Set([a.repositoryId]);
  const mac = catalog(), notify = vi.fn(), history = mac.openHistory(notify);
  const scope = { workspaceId: a.canonicalId, nativeWorkspaceId: a.id, bindingGeneration: 1 };
  const changes = () => openZerosDb().prepare("SELECT total_changes() AS n").get();
  const before = changes();
  const chats = await mac.listChats(a.id);
  expect(chats).toEqual([{ chatId: expect.stringMatching(/^[a-f0-9-]{36}$/), agentId: "opencode", title: "Existing", updatedAt: 2 }]);
  const chatId = chats[0]!.chatId;
  expect(await catalog().chatWorkspace(chatId)).toBe(a.id);
  expect(await mac.chatWorkspace(a.chat.id)).toBeNull();
  const page = () => history.page(scope, { chatId, limit: 10 }, () => true);
  expect(page()).toMatchObject({ rows: [{ message: { text: "a" } }] });
  expect(history.page({ ...scope, nativeWorkspaceId: b.id }, { chatId, limit: 10 }, () => true)).toBeNull();
  expect(history.page({ ...scope, workspaceId: b.canonicalId }, { chatId, limit: 10 }, () => true)).toBeNull();
  expect(changes()).toEqual(before);
  a.write("later");
  selected = null;
  vi.advanceTimersByTime(1000);
  expect(notify).not.toHaveBeenCalled();
  expect(page()).toBeNull();
  expect(await mac.chatWorkspace(chatId)).toBeNull();
  history.close();
});

it("rechecks the native binding when a chat moves and never leaks a planted value in a title", async () => {
  const a = local("a"), b = local("b");
  selected = "all";
  const wire = new CredentialTripwire();
  const planted = randomUUID().replaceAll("-", "");
  wire.add("fixture", planted);
  upsertChat({ ...a.chat, title: planted });
  const mac = new MacWorkspaces(() => selected, wire);
  const [visible] = await mac.listChats(a.id);
  expect(visible?.title === null).toBe(true);
  const old = visible!.chatId;
  expect(await mac.chatWorkspace(old)).toBe(a.id);
  upsertChat({ ...a.chat, folder: b.chat.folder, title: "Moved" });
  expect(await mac.chatWorkspace(old)).toBeNull();
  expect(mac.resolve(a.id, old)).toBeNull();
  const moved = (await mac.listChats(b.id)).find(chat => chat.title === "Moved");
  expect(moved?.chatId).toBeDefined();
  expect(moved?.chatId).not.toEqual(old);
});

it("respects Local's remote restriction and Design exclusions even after discovery", async () => {
  const a = local("a"), b = local("b");
  selected = "all";
  const mac = catalog();
  const [first] = await mac.listChats(a.id);
  const [second] = await mac.listChats(b.id);
  setWorkspaceRemoteRestricted(a.id, true);
  updateWorkspace(b.id, { viewMode: "design" });
  expect(mac.bindings()).toEqual([]);
  expect(await mac.getWorkspace(b.id)).toBeNull();
  expect(await mac.chatWorkspace(first!.chatId)).toBeNull();
  expect(mac.resolve(b.id, second!.chatId)).toBeNull();
});
