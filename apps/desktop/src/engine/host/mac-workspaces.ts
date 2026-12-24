import { createHash } from "node:crypto";
import { z } from "zod";
import { homedir } from "node:os";
import { openZerosDb } from "../db";
import { getChat, listChatsForFolder, type ChatRow } from "../db/chats";
import { canonicalRepoRoot, projectForRoot } from "../db/projects";
import { getWorkspaceById, getWorkspaceByPath } from "../git/state";
import type { Workspace } from "../git/types";
import type { HostEnginePort } from "./adapter";
import { hostPathProjector } from "./permission-text";
import { StoredChatHistory } from "./stored-history";
import type { HistoryProtection, RunningTurn } from "./stored-history-row";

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

type Shared = { workspace: Workspace; repositoryId: string; repository: string; workspaceId: string; nativeWorkspaceId: string };

const personalWorkspaces = `
  FROM workspaces w WHERE w.archived_at IS NULL AND w.placement = 'local'
   AND w.organization_id IS NULL AND w.canonical_id IS NOT NULL AND w.kind <> 'design'
   AND NOT EXISTS (SELECT 1 FROM remote_restricted_workspaces WHERE workspace_id = w.id)
   AND NOT EXISTS (SELECT 1 FROM workspace_lifecycle_journal WHERE workspace_id = w.id)`;

export class MacWorkspaces implements Pick<HostEnginePort, "getWorkspace" | "listChats" | "chatWorkspace" | "openHistory"> {
  private indexed = false;
  private readonly aliases = new Map<string, { native: string; local: string }>();

  constructor(private readonly selection: () => ProjectSelection | null, private readonly tripwire: HistoryProtection) {}

  protected selectedWorkspace(native: string) {
    return this.shared(getWorkspaceById(native));
  }

  projectIds() {
    return [...new Set(this.bindings().map(row => row.repositoryId))];
  }

  repositoryApproved(repositoryId: string) {
    const selected = this.selection();
    if (!selected || (selected !== "all" && !selected.has(repositoryId))) return false;
    if (openZerosDb().prepare(`SELECT 1 FROM repos r WHERE r.hidden = 0 AND r.canonical_id = ?
      AND r.root_path IN (SELECT w.repo_root ${personalWorkspaces})`).get(repositoryId)) return true;
    return this.bindings().some(row => row.repositoryId === repositoryId);
  }

  private shared(workspace: Workspace | null, selected = this.selection()): Shared | null {
    if (!selected || !workspace?.canonicalId || workspace.organizationId !== null || workspace.placement !== "local" ||
        workspace.archivedAt !== null || workspace.kind === "design" ||
        openZerosDb().prepare(`SELECT 1 FROM remote_restricted_workspaces WHERE workspace_id = ?
          UNION ALL SELECT 1 FROM workspace_lifecycle_journal WHERE workspace_id = ?`).get(workspace.id, workspace.id)) return null;
    const project = projectForRoot(workspace.repoRoot);
    if (!project || (selected !== "all" && !selected.has(project.canonicalId))) return null;
    return { workspace, workspaceId: workspace.canonicalId, nativeWorkspaceId: workspace.id, repositoryId: project.canonicalId, repository: project.name };
  }

  bindings() {
    const selected = this.selection();
    if (!selected) return [];
    const db = openZerosDb();
    const projects = new Map((db.prepare("SELECT root_path AS root, canonical_id AS id FROM repos WHERE hidden = 0").all() as { root: string; id: string }[])
      .map(({ root, id }) => [root, id]));
    // A workspace keeps its project's folder as it was opened, which may lead there through a link.
    const project = new Map<string, string | undefined>();
    const projectAt = (root: string) => {
      if (!project.has(root)) project.set(root, projects.get(root) ?? projects.get(canonicalRepoRoot(root)));
      return project.get(root);
    };
    return (db.prepare(`SELECT w.id AS nativeWorkspaceId, w.canonical_id AS workspaceId, w.repo_root AS root ${personalWorkspaces}`)
      .all() as { nativeWorkspaceId: string; workspaceId: string; root: string }[]).flatMap(({ root, ...row }) => {
      const repositoryId = projectAt(root);
      return repositoryId && (selected === "all" || selected.has(repositoryId)) ? [{ ...row, repositoryId }] : [];
    });
  }

  /** Each workspace with its own name and those of its chats, only to tell that one changed. */
  names() {
    const rows = openZerosDb().prepare(`SELECT w.canonical_id AS id, w.title AS title, (SELECT group_concat(c.id || ' ' || coalesce(c.title, ''), char(10))
      FROM chats c WHERE c.folder = w.path AND c.archived = 0 AND c.kind IS NOT 'terminal') AS chats ${personalWorkspaces}`)
      .all() as { id: string; title: string | null; chats: string | null }[];
    return new Map(rows.map(({ id, title, chats }) => [id, JSON.stringify([title, chats])]));
  }

  async getWorkspace(native: string, repository?: string) {
    const item = this.shared(getWorkspaceById(native));
    if (!item || (repository !== undefined && repository !== item.repositoryId)) return null;
    const { branch, title, status } = item.workspace;
    this.tripwire.refresh();
    if (this.tripwire.scan(branch)) return null;
    const name = this.title(item, item.repository)?.slice(0, 128);
    return { branch, title: this.title(item, title), status, ...(name && { repository: name }) };
  }

  private title(item: Shared, title?: string | null) {
    return title && !this.tripwire.scan(title)
      ? hostPathProjector({ checkout: item.workspace.path, home: homedir() })(title) : null;
  }

  protected idForLocalChat(local: string) {
    const chat = getChat(local);
    const workspace = chat && getWorkspaceByPath(chat.folder);
    return workspace?.canonicalId ? publicId(workspace.canonicalId, local) : null;
  }

  protected sharedChat(local: string) {
    const chat = getChat(local);
    if (!chat || chat.archived || chat.kind === "terminal") return null;
    const item = this.shared(getWorkspaceByPath(chat.folder));
    if (!item) return null;
    return { native: item.nativeWorkspaceId, workspaceId: item.workspaceId, chatId: this.alias(item, local), folder: chat.folder };
  }

  private alias(item: Shared, id: string) {
    const key = publicId(item.workspaceId, id);
    this.aliases.set(key, { native: item.nativeWorkspaceId, local: id });
    return key;
  }

  private chats(item: Shared, order?: "created" | "updated") {
    const { path } = item.workspace;
    if (getWorkspaceByPath(path)?.id !== item.nativeWorkspaceId) return [];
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
    const cached = this.lookup(chatId);
    if (!cached || cached.native !== native || publicId(item.workspaceId, cached.local) !== chatId) return null;
    const row = getChat(cached.local);
    return row && !row.archived && row.kind !== "terminal" && row.folder === item.workspace.path &&
      getWorkspaceByPath(row.folder)?.id === native ? row : null;
  }

  // Recovery can precede the first list. Index only ids, then learn new aliases
  // when publishing them. An alias never substitutes for a fresh access check.
  private lookup(chatId: string) {
    if (!this.indexed && !this.aliases.has(chatId)) {
      const rows = openZerosDb().prepare(`
        SELECT w.id AS native, w.canonical_id AS workspace, c.id AS local
          FROM workspaces w JOIN chats c ON c.folder = w.path
         WHERE w.placement = 'local' AND w.organization_id IS NULL AND w.canonical_id IS NOT NULL
           AND w.archived_at IS NULL AND c.archived = 0 AND c.kind IS NOT 'terminal'`
      ).all() as { native: string; workspace: string; local: string }[];
      for (const { native, workspace, local } of rows) this.aliases.set(publicId(workspace, local), { native, local });
      this.indexed = true;
    }
    return this.aliases.get(chatId);
  }

  protected workspaceFor(chatId: string) {
    const cached = this.lookup(chatId);
    return cached && this.resolve(cached.native, chatId) ? cached.native : null;
  }

  async chatWorkspace(chatId: string) { return this.workspaceFor(chatId); }

  protected running(_local: string): RunningTurn | undefined { return undefined; }

  openHistory(notify: Parameters<NonNullable<HostEnginePort["openHistory"]>>[0]) {
    return new StoredChatHistory({
      notify, tripwire: this.tripwire,
      resolve: (native, id, workspaceId) => {
        const chat = this.resolve(native, id, workspaceId);
        return chat ? { localId: chat.id, checkout: chat.folder, home: homedir(), running: this.running(chat.id) } : null;
      },
    });
  }
}
