import { createHash } from "node:crypto";
import { z } from "zod";
import { homedir } from "node:os";
import { getChat, listChatsForFolder, resolveWorkspaceIdForFolder, type ChatRow } from "../db/chats";
import { projectForRoot } from "../db/projects";
import { getWorkspaceById, getWorkspaceLifecycle, listRemoteRestrictedWorkspaceIds, listWorkspaces } from "../git/state";
import type { Workspace } from "../git/types";
import type { HostEnginePort } from "./adapter";
import { hostPathProjector } from "./permission-text";
import { StoredChatHistory } from "./stored-history";
import type { HistoryProtection } from "./stored-history-row";

export type ProjectSelection = "all" | ReadonlySet<string>;

// Local ids predate the wire UUIDs. Bind the alias to this workspace so moving
// a chat never makes a previous controller's cursor valid in another project.
export const newMacChatId = (workspaceId: string, chatId: string) => `chat-mac-${workspaceId}-${chatId}`;

function publicId(workspaceId: string, chatId: string) {
  const prefix = newMacChatId(workspaceId, "");
  if (chatId.startsWith(prefix) && z.uuid().safeParse(chatId.slice(prefix.length)).success) return chatId.slice(prefix.length);
  const hash = createHash("sha256").update(JSON.stringify(["zeros-mac-chat", workspaceId, chatId])).digest();
  hash[6] = (hash[6]! & 0x0f) | 0x80;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  const hex = hash.toString("hex", 0, 16);
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

type Shared = { workspace: Workspace; repositoryId: string; workspaceId: string; nativeWorkspaceId: string };

export class MacWorkspaces implements Pick<HostEnginePort, "getWorkspace" | "listChats" | "chatWorkspace" | "openHistory"> {
  private readonly aliases = new Map<string, { native: string; local: string }>();

  constructor(private readonly selection: () => ProjectSelection | null, private readonly tripwire: HistoryProtection) {}

  protected selectedWorkspace(native: string) {
    return this.shared(getWorkspaceById(native));
  }

  private shared(workspace: Workspace | null, selected = this.selection(), restricted = listRemoteRestrictedWorkspaceIds()): Shared | null {
    if (!selected || !workspace?.canonicalId || workspace.organizationId !== null || workspace.placement !== "local" ||
        workspace.archivedAt !== null || restricted.has(workspace.id) || getWorkspaceLifecycle(workspace.id)) return null;
    const project = projectForRoot(workspace.repoRoot);
    if (!project || project.repoRoot !== workspace.repoRoot || (selected !== "all" && !selected.has(project.canonicalId))) return null;
    return { workspace, workspaceId: workspace.canonicalId, nativeWorkspaceId: workspace.id, repositoryId: project.canonicalId };
  }

  bindings() {
    const selected = this.selection();
    if (!selected) return [];
    const restricted = listRemoteRestrictedWorkspaceIds();
    return listWorkspaces({ archived: false }).flatMap(workspace => {
      const item = this.shared(workspace, selected, restricted);
      if (!item) return [];
      const { workspaceId, nativeWorkspaceId, repositoryId } = item;
      return [{ workspaceId, nativeWorkspaceId, repositoryId }];
    });
  }

  async getWorkspace(native: string, repository?: string) {
    const item = this.shared(getWorkspaceById(native));
    if (!item || (repository !== undefined && repository !== item.repositoryId)) return null;
    const { branch, title, status } = item.workspace;
    this.tripwire.refresh();
    if (this.tripwire.scan(branch)) return null;
    return { branch, title: this.title(item, title), status };
  }

  private title(item: Shared, title?: string | null) {
    return title && !this.tripwire.scan(title)
      ? hostPathProjector({ checkout: item.workspace.path, home: homedir() })(title) : null;
  }

  private alias(item: Shared, id: string) {
    const key = publicId(item.workspaceId, id);
    if (this.aliases.size >= 4096) this.aliases.delete(this.aliases.keys().next().value!);
    this.aliases.set(key, { native: item.nativeWorkspaceId, local: id });
    return key;
  }

  private chats(item: Shared, order?: "created" | "updated") {
    const { path } = item.workspace;
    if (resolveWorkspaceIdForFolder(path) !== item.nativeWorkspaceId) return [];
    return listChatsForFolder(path, order).filter(chat => chat.kind !== "terminal");
  }

  async listChats(native: string, order?: "created" | "updated") {
    const item = this.shared(getWorkspaceById(native));
    if (!item) return [];
    this.tripwire.refresh();
    return this.chats(item, order).map(({ id, agentId, title, updatedAt }) =>
      ({ chatId: this.alias(item, id), agentId: agentId && !this.tripwire.scan(agentId) ? agentId : null,
        title: this.title(item, title), updatedAt }));
  }

  resolve(native: string, chatId: string, workspaceId?: string): ChatRow | null {
    const item = this.shared(getWorkspaceById(native));
    if (!item || (workspaceId !== undefined && workspaceId !== item.workspaceId)) return null;
    const cached = this.aliases.get(chatId);
    if (cached) {
      if (cached.native !== native || publicId(item.workspaceId, cached.local) !== chatId) return null;
      const row = getChat(cached.local);
      return row && !row.archived && row.kind !== "terminal" && row.folder === item.workspace.path &&
        resolveWorkspaceIdForFolder(row.folder) === native ? row : null;
    }
    // A queued operation may recover before the window has opened its first page.
    const row = this.chats(item).find(row => publicId(item.workspaceId, row.id) === chatId);
    if (row) this.alias(item, row.id);
    return row ?? null;
  }

  protected workspaceFor(chatId: string) {
    const cached = this.aliases.get(chatId);
    if (cached) return this.resolve(cached.native, chatId) ? cached.native : null;
    for (const { nativeWorkspaceId } of this.bindings()) if (this.resolve(nativeWorkspaceId, chatId)) return nativeWorkspaceId;
    return null;
  }

  async chatWorkspace(chatId: string) { return this.workspaceFor(chatId); }

  openHistory(notify: Parameters<NonNullable<HostEnginePort["openHistory"]>>[0]) {
    return new StoredChatHistory({
      notify, tripwire: this.tripwire,
      resolve: (native, id, workspaceId) => {
        const chat = this.resolve(native, id, workspaceId);
        return chat ? { localId: chat.id, checkout: chat.folder, home: homedir() } : null;
      },
    });
  }
}
