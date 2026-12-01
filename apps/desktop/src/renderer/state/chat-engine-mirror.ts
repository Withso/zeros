import type { ChatSnapshotWire } from "../platform/bridge/workspace-bridge";
import type { CloudWorkspaceTarget } from "../platform/bridge/cloud-workspace-key";
import { isCloudWorkspace } from "../platform/bridge/cloud-workspace-key";
import { canMirrorChat, chatsAheadOfEngine, persistedChatDiff, reconcileChatSnapshot, samePersistedChat, type ReconciledChatSnapshot } from "./chat-reconciliation";
import { CloudChatEdits, type ChatEditField, type ChatEditOutcome, type ChatEditRequest } from "./cloud-chat-field-edits";
import { rowToThread } from "./chat-row-wire";
import type { ChatSyncMetrics } from "./chat-sync-metrics";
import type { ChatThread } from "./store";

/** After a worker answers that it predates field edits, its workspace writes whole rows this long, then tries
 * field edits again (the workspace may have woken on a newer worker). */
export const WHOLE_ROW_RETRY_MS = 60_000;

export interface ChatEngineMirrorIo {
  /** Durably writes rows; `previous` holds the engine copy each row replaces. */
  persist(rows: ChatThread[], previous: ReadonlyMap<string, ChatThread | undefined>): Promise<void>;
  /** Sends cloud chats' field edits; one outcome per request, in order. */
  edit(requests: ChatEditRequest[]): Promise<ChatEditOutcome[]>;
  /** This installation's writer ID and its next edit sequence, both durable across launches. */
  writer(): string;
  nextSequence(): number;
  /** Show the renderer `reconcile(current chats, lastSnapshot)` again: an answered edit changed what it shows. */
  refresh(): void;
  deleteChat(id: string): Promise<void>;
  /** A rename or archive held by the control plane reaches the worker through it. */
  hasPendingEdit(id: string): boolean;
  /** The title or archive state a held control-plane edit shows until it is answered. */
  pendingEditValues(id: string): { title?: string; archived?: boolean } | undefined;
  canSyncCloud(target: CloudWorkspaceTarget): boolean;
  metrics: Pick<ChatSyncMetrics, "pushed">;
  warn(message: string, error: unknown): void;
  now?(): number;
}

/** The renderer's copy of what each engine last confirmed, and the writes that
 *  keep the engine level with the renderer. Each backend confirms separately.
 *  A cloud chat whose worker numbers its rows is edited by field: only a user's
 *  action records an edit (`recordEdit`), and its rows are shown as the worker's
 *  row with this desktop's pending edits. Local chats, chats of older workers and
 *  new chats keep whole-row writes. */
export class ChatEngineMirror {
  revalidated = false;
  private rows = new Map<string, ChatThread>();
  private deleted = new Set<string>();
  private confirmedCloud = new Set<string>();
  private confirmedLocal = false;
  /** The renderer's latest row of each chat edited by field, for the identity clear sent with an edit. */
  private latest = new Map<string, ChatThread>();
  /** Cloud workspaces whose worker refused `chats.edit`, until when they write whole rows instead. */
  private wholeRow = new Map<string, number>();
  private readonly edits: CloudChatEdits;
  lastSnapshot: ChatSnapshotWire | null = null;

  constructor(private readonly io: ChatEngineMirrorIo) {
    this.edits = new CloudChatEdits({
      send: requests => {
        io.metrics.pushed(requests.map(request => ({ id: request.row.id, fields: request.fields.length ? request.fields : ["updatedAt"] })));
        return io.edit(requests);
      },
      rows: chatId => {
        const base = this.rows.get(chatId);
        if (!base || !this.byField(base, this.confirmedCloud)) return undefined;
        return { base, row: this.latest.get(chatId) ?? base };
      },
      refresh: io.refresh,
      unsupported: folder => {
        this.wholeRow.set(folder, this.now() + WHOLE_ROW_RETRY_MS);
        this.edits.forgetWhere(chatId => this.rows.get(chatId)?.folder === folder);
        // The renderer still shows the user's edits; written as whole rows, as before field edits existed.
        this.push(chatsAheadOfEngine([...this.latest.values()].filter(chat => chat.folder === folder), this.rows));
      },
      warn: io.warn,
      writer: io.writer,
      nextSequence: io.nextSequence,
    });
  }

  private now(): number { return this.io.now?.() ?? Date.now(); }

  reset(): void {
    this.edits.reset();
    this.latest = new Map();
    this.wholeRow = new Map();
    this.lastSnapshot = null;
    this.revalidated = false;
    this.rows = new Map();
    this.deleted = new Set();
    this.confirmedCloud = new Set();
    this.confirmedLocal = false;
  }

  localReadinessLost(): void { this.confirmedLocal = false; }

  /** A user's action changed a chat row. For a cloud chat it is recorded as a field edit (also before its
   * workspace confirms, and sent once it does); `carried` fields reach the worker another way. */
  recordEdit(before: ChatThread, after: ChatThread, carried: readonly ChatEditField[] = []): void {
    if (!isCloudWorkspace(after.folder)) return;
    const base = this.rows.get(after.id);
    if (base && !this.byField(base, this.confirmedCloud)) return;
    this.latest.set(after.id, after);
    if (this.edits.record(before, after, new Set(carried))) this.edits.flush();
  }

  /** Reconcile the renderer's chats with a confirmed snapshot and publish it as
   *  the baseline before the renderer dispatches it, so rows it brought are
   *  not echoed back. */
  reconcile(local: ChatThread[], snapshot: ChatSnapshotWire): ReconciledChatSnapshot {
    this.lastSnapshot = snapshot;
    const confirmedCloud = new Set(snapshot.confirmedCloudWorkspaces ?? []);
    // A read older than the row this mirror last confirmed does not replace it.
    const edited = new Map<string, ChatThread>();
    const recovered = snapshot.chats.map(rowToThread).map(remote => {
      if (!this.byField(remote, confirmedCloud)) {
        // Edits recorded before this workspace confirmed go as whole rows when its worker does not number them.
        if (canMirrorChat(remote, confirmedCloud, true)) { this.edits.forget(remote.id); this.latest.delete(remote.id); }
        return remote;
      }
      const prior = this.rows.get(remote.id);
      const base = prior?.revision !== undefined && prior.revision > remote.revision! ? prior : remote;
      edited.set(remote.id, base);
      return base;
    });
    // A deleted chat, or one its confirmed workspace no longer lists, has nothing left to edit.
    const listed = new Set(recovered.map(chat => chat.id));
    for (const [id, chat] of this.rows)
      if (snapshot.chatDeletions.includes(id) || (!listed.has(id) && canMirrorChat(chat, confirmedCloud, true))) {
        this.edits.forget(id); this.latest.delete(id);
      }
    const reconciled = reconcileChatSnapshot(local, recovered, snapshot.chatDeletions,
      snapshot.confirmedCloudWorkspaces, snapshot.confirmedLocalChats);
    this.confirm(snapshot, recovered);
    if (!edited.size) return reconciled;
    const localById = new Map(local.map(chat => [chat.id, chat] as const));
    let replaced = false;
    const chats = reconciled.chats.map(chat => {
      const base = edited.get(chat.id);
      if (!base) return chat;
      // Settle first: an accepted value this row shows, or one a later edit elsewhere replaced, is not shown over it.
      this.edits.settle(base);
      // The renderer shows the worker's row, this desktop's pending edits, and a rename or archive the control
      // plane still holds. Its own copy never overrides the worker: every user edit was recorded when made.
      const held = this.io.hasPendingEdit(chat.id) ? this.io.pendingEditValues(chat.id) : undefined;
      // Product mode keeps its own revision rule (reconcileChatSnapshot).
      const next = { ...this.edits.view(base), ...held, composerMode: chat.composerMode, composerModeRevision: chat.composerModeRevision };
      const row = localById.get(chat.id);
      const result = row && samePersistedChat(row, next) ? row : next;
      if (result !== chat) replaced = true;
      return result;
    });
    this.edits.flush();
    return { ...reconciled, chats: replaced ? chats : reconciled.chats, rowsToPush: reconciled.rowsToPush.filter(chat => !edited.has(chat.id)) };
  }

  /** Whether a worker row is edited by field: a confirmed cloud workspace whose worker numbers its rows. */
  private byField(chat: ChatThread, confirmedCloud: ReadonlySet<string>): boolean {
    if (chat.revision === undefined || !isCloudWorkspace(chat.folder)) return false;
    const until = this.wholeRow.get(chat.folder);
    if (until !== undefined) {
      if (this.now() < until) return false;
      this.wholeRow.delete(chat.folder);
    }
    return canMirrorChat(chat, confirmedCloud, true, this.io.canSyncCloud);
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
   *  reconciliation cannot send a duplicate batch back to the engine. A chat
   *  edited by field is never written whole. */
  push(candidates: ChatThread[]): void {
    const rows = candidates.filter((chat) => !this.io.hasPendingEdit(chat.id) &&
      canMirrorChat(chat, this.confirmedCloud, this.confirmedLocal, this.io.canSyncCloud) &&
      !(this.rows.has(chat.id) && this.byField(this.rows.get(chat.id)!, this.confirmedCloud)));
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
    this.latest.delete(id);
    this.edits.forget(id);
  }

  /** Mirror a changed chat list once its backend has confirmed a snapshot. */
  pushAhead(chats: readonly ChatThread[]): void {
    if (this.revalidated) this.push(chatsAheadOfEngine(chats, this.rows));
  }
}
