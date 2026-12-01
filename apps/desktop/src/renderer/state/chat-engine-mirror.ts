import type { ChatSnapshotWire } from "../platform/bridge/workspace-bridge";
import type { CloudWorkspaceTarget } from "../platform/bridge/cloud-workspace-key";
import { isCloudWorkspace } from "../platform/bridge/cloud-workspace-key";
import { canMirrorChat, chatsAheadOfEngine, persistedChatDiff, reconcileChatSnapshot, samePersistedChat, type ReconciledChatSnapshot } from "./chat-reconciliation";
import { CloudChatEdits, type ChatEditOutcome, type ChatEditRequest } from "./cloud-chat-field-edits";
import { rowToThread } from "./chat-row-wire";
import type { ChatSyncMetrics } from "./chat-sync-metrics";
import type { ChatThread } from "./store";

export interface ChatEngineMirrorIo {
  /** Durably writes rows; `previous` holds the engine copy each row replaces. */
  persist(rows: ChatThread[], previous: ReadonlyMap<string, ChatThread | undefined>): Promise<void>;
  /** Sends cloud chats' field edits; one outcome per request, in order. */
  edit(requests: ChatEditRequest[]): Promise<ChatEditOutcome[]>;
  newId(): string;
  /** Show the renderer `reconcile(current chats, lastSnapshot)` again: an answered edit changed what it shows. */
  refresh(): void;
  deleteChat(id: string): Promise<void>;
  /** A rename or archive held by the control plane reaches the worker through it. */
  hasPendingEdit(id: string): boolean;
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
  /** For a chat edited by field: the renderer's row as it showed the last worker row given to it (after the
   * store's own normalization), advanced by each edit captured since. A difference from it is a user edit. */
  private shown = new Map<string, ChatThread>();
  /** Cloud workspaces whose worker refused `chats.edit` in this session: whole-row writes, as before. */
  private wholeRow = new Set<string>();
  private readonly edits: CloudChatEdits;
  lastSnapshot: ChatSnapshotWire | null = null;

  constructor(private readonly io: ChatEngineMirrorIo) {
    this.edits = new CloudChatEdits({
      send: requests => {
        io.metrics.pushed(requests.map(request => ({ id: request.row.id, fields: request.fields.length ? request.fields : ["updatedAt"] })));
        return io.edit(requests);
      },
      rows: chatId => {
        const base = this.rows.get(chatId), row = this.shown.get(chatId);
        return base && row ? { base, row } : undefined;
      },
      refresh: io.refresh,
      unsupported: folder => {
        this.wholeRow.add(folder);
        const chats = [...this.shown.values()].filter(chat => chat.folder === folder);
        this.edits.forgetWhere(chatId => chats.some(chat => chat.id === chatId));
        for (const chat of chats) this.shown.delete(chat.id);
        this.push(chatsAheadOfEngine(chats, this.rows));
      },
      warn: io.warn,
      newId: io.newId,
    });
  }

  /** The store's chats right after a snapshot was applied: the baseline later user edits are compared with. */
  hydrated(chats: readonly ChatThread[]): void {
    for (const chat of chats) if (this.shown.has(chat.id)) this.shown.set(chat.id, chat);
  }

  reset(): void {
    this.edits.reset();
    this.shown = new Map();
    this.wholeRow = new Set();
    this.lastSnapshot = null;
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
    this.lastSnapshot = snapshot;
    let recovered = snapshot.chats.map(rowToThread);
    const confirmedCloud = new Set(snapshot.confirmedCloudWorkspaces ?? []);
    // Cloud chats on a worker that numbers its rows are edited by field. A read older than the row this mirror
    // last confirmed does not replace it, and the renderer's changes since become pending edits before the
    // snapshot is applied, so neither a stale read nor a clock difference can revert one.
    const edited = new Map<string, ChatThread>();
    recovered = recovered.map(remote => {
      // A copy without a revision (the control plane's, from before the worker numbered this row) starts over:
      // what the renderer showed with it is never a baseline for edits.
      if (!this.byField(remote, confirmedCloud)) { this.shown.delete(remote.id); return remote; }
      const prior = this.rows.get(remote.id);
      const base = prior?.revision !== undefined && prior.revision > remote.revision! ? prior : remote;
      edited.set(remote.id, base);
      return base;
    });
    const localById = new Map(local.map(chat => [chat.id, chat] as const));
    // Only a change from what the renderer showed is a user edit: a boot cache or other prior copy never is.
    for (const id of edited.keys()) {
      const row = localById.get(id), before = this.shown.get(id);
      if (row && before && !this.io.hasPendingEdit(id) && this.edits.capture(row, before)) this.shown.set(id, row);
    }
    // A deleted chat, or one its confirmed workspace no longer lists, has nothing left to edit.
    const listed = new Set(recovered.map(chat => chat.id));
    for (const [id, chat] of this.rows)
      if (snapshot.chatDeletions.includes(id) || (!listed.has(id) && canMirrorChat(chat, confirmedCloud, true))) {
        this.edits.forget(id); this.shown.delete(id);
      }
    const reconciled = reconcileChatSnapshot(local, recovered, snapshot.chatDeletions,
      snapshot.confirmedCloudWorkspaces, snapshot.confirmedLocalChats);
    this.confirm(snapshot, recovered);
    if (!edited.size) return reconciled;
    let replaced = false;
    const chats = reconciled.chats.map(chat => {
      const base = edited.get(chat.id);
      if (!base) return chat;
      // A rename or archive the control plane holds keeps today's row rule; it reaches the worker that way.
      if (this.io.hasPendingEdit(chat.id)) { this.shown.set(chat.id, chat); return chat; }
      // Settle first: an accepted value this row shows, or one a later edit elsewhere replaced, is not shown over it.
      this.edits.settle(base);
      const shown = this.edits.view(base), row = localById.get(chat.id);
      // Product mode keeps its own revision rule (reconcileChatSnapshot).
      const next = { ...shown, composerMode: chat.composerMode, composerModeRevision: chat.composerModeRevision };
      const result = row && samePersistedChat(row, next) ? row : next;
      if (result !== chat) replaced = true;
      this.shown.set(chat.id, result);
      return result;
    });
    this.edits.flush();
    return { ...reconciled, chats: replaced ? chats : reconciled.chats, rowsToPush: reconciled.rowsToPush.filter(chat => !edited.has(chat.id)) };
  }

  /** Whether a worker row is edited by field: a confirmed cloud workspace whose worker numbers its rows. */
  private byField(chat: ChatThread, confirmedCloud: ReadonlySet<string>): boolean {
    return chat.revision !== undefined && isCloudWorkspace(chat.folder) && !this.wholeRow.has(chat.folder) &&
      canMirrorChat(chat, confirmedCloud, true, this.io.canSyncCloud);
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
    const mirrored = candidates.filter((chat) => !this.io.hasPendingEdit(chat.id) &&
      canMirrorChat(chat, this.confirmedCloud, this.confirmedLocal, this.io.canSyncCloud));
    const rows: ChatThread[] = [];
    let captured = false;
    for (const chat of mirrored) {
      const base = this.rows.get(chat.id), before = this.shown.get(chat.id);
      if (!base || !this.byField(base, this.confirmedCloud)) { rows.push(chat); continue; }
      if (before && this.edits.capture(chat, before)) { this.shown.set(chat.id, chat); captured = true; }
    }
    if (captured) this.edits.flush();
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
   *  other client again. */
  removed(id: string): void {
    if (!this.deleted.has(id)) void this.io.deleteChat(id).catch(() => {});
    this.rows.delete(id);
    this.shown.delete(id);
    this.edits.forget(id);
  }

  /** Mirror a changed chat list once its backend has confirmed a snapshot. */
  pushAhead(chats: readonly ChatThread[]): void {
    if (!this.revalidated) return;
    // A chat edited by field compares by field, not by time; chatsAheadOfEngine would skip a slower clock's edit.
    const byField = chats.filter(chat => { const base = this.rows.get(chat.id); return !!base && this.byField(base, this.confirmedCloud); });
    this.push([...byField, ...chatsAheadOfEngine(chats.filter(chat => !byField.includes(chat)), this.rows)]);
  }
}
