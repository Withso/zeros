import type { ChatSnapshotWire } from "../platform/bridge/workspace-bridge";
import { isCloudWorkspace, type CloudWorkspaceTarget } from "../platform/bridge/cloud-workspace-key";
import { cloudFolderForChatId } from "./boot-active-chat";
import { isRemoteChatRow } from "./remote-destination";
import { canMirrorChat, chatsAheadOfEngine, persistedChatDiff, reconcileChatSnapshot, type ReconciledChatSnapshot } from "./chat-reconciliation";
import { rowToThread } from "./chat-row-wire";
import type { ChatSyncMetrics } from "./chat-sync-metrics";
import type { ChatThread } from "./store";

export interface ChatEngineMirrorIo {
  /** Durably writes rows; `previous` holds the engine copy each row replaces. */
  persist(rows: ChatThread[], previous: ReadonlyMap<string, ChatThread | undefined>): Promise<void>;
  deleteChat(id: string): Promise<void>;
  /** A rename or archive held by the control plane reaches the worker through it. */
  hasPendingEdit(id: string): boolean;
  hasPendingReopen?(id: string): boolean;
  canSyncCloud(target: CloudWorkspaceTarget): boolean;
  metrics: Pick<ChatSyncMetrics, "pushed">;
  warn(message: string, error: unknown): void;
}

/** The renderer's copy of what each engine last confirmed, and the writes that
 *  keep the engine level with the renderer. Each backend confirms separately. */
export class ChatEngineMirror {
  revalidated = false;
  private rows = new Map<string, ChatThread>();
  private deleted = new Set<string>();
  private confirmedCloud = new Set<string>();
  private confirmedLocal = false;

  constructor(private readonly io: ChatEngineMirrorIo) {}

  reset(): void {
    this.revalidated = false;
    this.rows = new Map();
    this.deleted = new Set();
    this.confirmedCloud = new Set();
    this.confirmedLocal = false;
  }

  localReadinessLost(): void { this.confirmedLocal = false; }

  /** Reconcile the renderer's chats with a confirmed snapshot and publish it as
   *  the baseline before the renderer dispatches it, so rows it brought are
   *  not echoed back. */
  reconcile(local: ChatThread[], snapshot: ChatSnapshotWire): ReconciledChatSnapshot {
    const recovered = snapshot.chats.map(rowToThread);
    const reconciled = reconcileChatSnapshot(local, recovered, snapshot.chatDeletions,
      snapshot.confirmedCloudWorkspaces, snapshot.confirmedLocalChats);
    const hasPendingReopen = this.io.hasPendingReopen;
    if (reconciled.chats !== local && hasPendingReopen) {
      const reopened = new Map(local.filter(chat => !chat.archived && hasPendingReopen(chat.id))
        .map(chat => [chat.id, chat]));
      if (reopened.size) reconciled.chats = reconciled.chats.map(chat => {
        const held = reopened.get(chat.id);
        // A confirmed remote row may still carry the archive while the reopen is backing off.
        return chat.archived && held ? { ...chat, archived: false, createdAt: held.createdAt } : chat;
      });
    }
    this.confirm(snapshot, recovered);
    return reconciled;
  }

  private confirm(snapshot: ChatSnapshotWire, recovered: readonly ChatThread[]): void {
    this.rows = new Map(recovered.map((chat) => [chat.id, chat] as const));
    this.deleted = new Set(snapshot.chatDeletions);
    this.confirmedCloud = new Set(snapshot.confirmedCloudWorkspaces ?? []);
    this.confirmedLocal = snapshot.confirmedLocalChats !== false;
    this.revalidated = true;
  }

  /** Write only rows that are genuinely ahead of the last engine snapshot.
   *  Optimistically advance the mirror so a React effect caused by the same
   *  reconciliation cannot send a duplicate batch back to the engine. */
  push(candidates: ChatThread[]): void {
    const rows = candidates.filter((chat) => !this.io.hasPendingEdit(chat.id) &&
      canMirrorChat(chat, this.confirmedCloud, this.confirmedLocal, this.io.canSyncCloud));
    if (rows.length === 0) return;
    const engineRows = this.rows;
    const previous = new Map<string, ChatThread | undefined>();
    for (const row of rows) {
      previous.set(row.id, engineRows.get(row.id));
      engineRows.set(row.id, row);
      this.deleted.delete(row.id);
    }
    this.io.metrics.pushed(rows.map((row) => {
      const prior = previous.get(row.id);
      return { id: row.id, fields: prior ? persistedChatDiff(prior, row) : ["new"] };
    }));
    this.io.persist(rows, previous).catch((err) => {
      // Roll back only entries that still point at this failed batch. A newer
      // user edit or live snapshot must never be overwritten by the rollback.
      for (const row of rows) {
        if (engineRows.get(row.id) !== row) continue;
        const prior = previous.get(row.id);
        if (prior) engineRows.set(row.id, prior);
        else engineRows.delete(row.id);
      }
      this.io.warn("[Zeros] engine chat mirror failed:", err);
    });
  }

  /** A chat left the renderer's list. A tombstone-driven removal is already
   *  durable; echoing the delete would mint a new revision and notify every
   *  other client again. `prior` is the row as the renderer last held it: a
   *  remote host owns its chats, so a row it owns (by id or by folder, here or
   *  in the engine's copy) never becomes a Local delete. A Cloud chat is not
   *  deleted either: its list is also dropped and loaded again, as when the same
   *  account signs in again, and what a person deletes is asked for by name. */
  removed(prior: ChatThread): void {
    const { id } = prior;
    const remote = isRemoteChatRow(prior) || isRemoteChatRow(this.rows.get(id) ?? {});
    const cloud = isCloudWorkspace(prior.folder) || cloudFolderForChatId(id) !== null;
    if (!this.deleted.has(id) && !remote && !cloud) void this.io.deleteChat(id).catch(() => {});
    this.rows.delete(id);
  }

  /** Mirror a changed chat list once its backend has confirmed a snapshot. */
  pushAhead(chats: readonly ChatThread[]): void {
    if (this.revalidated) this.push(chatsAheadOfEngine(chats, this.rows));
  }
}
