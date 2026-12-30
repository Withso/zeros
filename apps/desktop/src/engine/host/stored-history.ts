import { LOCAL_INTERRUPTION_PREFIX } from "../../../shared/turn-failure";
import type { ChatSlots } from "./chat-slots";
import { randomBytes } from "node:crypto";
import {
  REMOTE_HISTORY_MAX_BYTES, REMOTE_HISTORY_MAX_ROWS, RemoteHistoryChangesResultSchema, RemoteHistoryResultSchema,
  type RemoteChatHistory, type RemoteChatHistoryChanges, type RemoteHistoryChangesParams, type RemoteHistoryEvent,
  type RemoteHistoryParams, type RemoteHistoryRow,
} from "@zeros/protocol/remote-history";
import { REMOTE_TRANSCRIPT_ENTRY_MAX_BYTES } from "@zeros/protocol/remote-agents";
import { openZerosDb } from "../db";
import {
  flushStreamingChatMessages, observeStoredMessages, TURN_OPENING_ANY_USER_ORD_SQL, TURN_OPENING_ORD_SQL, type PersistedMessageRow,
} from "../db/messages";
import type { HostPathRoots } from "./agent-updates";
import { projectHistoryRow, type HistoryProtection, type RunningTurn } from "./stored-history-row";

type Scope = { workspaceId: string; nativeWorkspaceId: string; bindingGeneration: number };
type Source = HostPathRoots & { localId: string; running?: RunningTurn };
type Dependencies = {
  resolve(nativeWorkspaceId: string, chatId: string, workspaceId: string): Source | null;
  tripwire: HistoryProtection;
  notify(event: RemoteHistoryEvent): void;
};
type Watch = {
  workspaceId: string; generation: number; localId: string; current(): boolean;
  cursor: string; changes: { before: string; msgId: string }[];
  quiet?: boolean; pending?: boolean; schedule(): void;
  /** When the last notice went out. */
  told: number; timer?: ReturnType<typeof setTimeout>; stop(): void;
};
const next = () => randomBytes(24).toString("base64url");
const MAX_CHATS = 64, MAX_CHANGES = 512;
/** Between two notices of one chat. The first after a pause goes out at once. */
const NOTICE_MS = 1_000;
const budget = REMOTE_HISTORY_MAX_BYTES - 1024;
const size = (row: RemoteHistoryRow) => Buffer.byteLength(JSON.stringify(row)) + 1;
const fields = "SELECT msg_id AS msgId, ord, kind, payload, created_at AS createdAt FROM chat_messages WHERE chat_id = ? AND ";

/** One per connection. Only an opened chat retains ids, never payloads or database-wide revision numbers. */
export class StoredChatHistory {
  interruption?: (operation: string) => string | undefined;
  private readonly watches = new Map<string, Watch>();
  private focused?: ReadonlySet<string>;
  private slots?: ChatSlots;
  constructor(private readonly deps: Dependencies) {}

  pace(slots?: ChatSlots) {
    if (!slots && !this.slots) return;
    this.slots = slots;
    for (const watch of this.watches.values()) if (watch.pending) watch.schedule();
  }

  focus(selection?: ReadonlySet<string>): void {
    this.focused = selection;
    for (const [chatId, watch] of this.watches) {
      if (!selection || selection.has(watch.workspaceId + "/" + chatId)) watch.quiet = false;
      if (this.slots && watch.pending) watch.schedule();
    }
  }

  private watch(scope: Scope, chatId: string, localId: string, allowed: () => boolean): Watch {
    const known = this.watches.get(chatId);
    if (known && this.same(known, scope, localId) && known.current()) {
      this.watches.delete(chatId);
      this.watches.set(chatId, known);
      return known;
    }
    known?.stop();
    if (this.watches.size >= MAX_CHATS) this.watches.values().next().value!.stop();
    const watch: Watch = {
      workspaceId: scope.workspaceId, generation: scope.bindingGeneration, localId, cursor: next(), changes: [], told: -Infinity,
      current: () => allowed() && this.deps.resolve(scope.nativeWorkspaceId, chatId, scope.workspaceId)?.localId === localId,
      schedule: () => {
        clearTimeout(watch.timer);
        const hidden = () => this.focused?.has(scope.workspaceId + "/" + chatId) === false;
        if (this.slots && hidden()) return;
        const due = watch.told + NOTICE_MS;
        const next = this.slots?.next(due) ?? due;
        watch.timer = setTimeout(() => {
          const now = performance.now();
          if (this.slots && (hidden() || this.slots.next(due, now) > now)) return watch.schedule();
          try {
            if (!watch.current()) return watch.stop();
            flushStreamingChatMessages(localId);
            watch.told = now;
            this.slots?.sent();
            watch.quiet = hidden();
            watch.pending = false;
            this.deps.notify({ kind: "history", workspaceId: scope.workspaceId, chatId, cursor: watch.cursor });
          } catch { watch.stop(); }
        }, Math.max(0, Math.ceil(next - performance.now())));
        watch.timer.unref?.();
      },
      stop: () => {
        unsubscribe();
        clearTimeout(watch.timer);
        this.watches.delete(chatId);
      },
    };
    const unsubscribe = observeStoredMessages(localId, rows => {
      if (!rows || watch.changes.length + rows.length > MAX_CHANGES) {
        watch.changes.length = 0;
        watch.cursor = next();
      } else for (const { msgId, kind } of rows) {
        if (kind === "error_notice" && msgId.startsWith(LOCAL_INTERRUPTION_PREFIX)) continue;
        watch.changes.push({ before: watch.cursor, msgId });
        watch.cursor = next();
      }
      // Keep advancing the change log for an unseen chat, even after its one notice.
      if (!watch.quiet && !watch.pending) {
        watch.pending = true;
        watch.schedule();
      }
    });
    this.watches.set(chatId, watch);
    return watch;
  }

  private same(watch: Watch, scope: Scope, localId: string) {
    return watch.localId === localId && watch.workspaceId === scope.workspaceId && watch.generation === scope.bindingGeneration;
  }

  close() { for (const watch of this.watches.values()) watch.stop(); }
  prune() { for (const watch of this.watches.values()) if (!watch.current()) watch.stop(); }

  page(scope: Scope, { chatId, limit, beforeMsgId }: RemoteHistoryParams, allowed: () => boolean): RemoteChatHistory | null {
    const source = allowed() && this.deps.resolve(scope.nativeWorkspaceId, chatId, scope.workspaceId);
    if (!source) return null;
    const { localId } = source, db = openZerosDb();
    flushStreamingChatMessages(localId);
    this.deps.tripwire.refresh();
    return db.transaction(() => {
      const before = beforeMsgId ? db.prepare("SELECT ord FROM chat_messages WHERE chat_id = ? AND msg_id = ?")
        .get(localId, beforeMsgId) as { ord: number } | undefined : undefined;
      if (beforeMsgId && !before) return { chatId, reset: true as const };
      const ords = db.prepare(`SELECT ord FROM chat_messages WHERE chat_id = ? AND ord < ?
        AND NOT (kind = 'error_notice' AND msg_id GLOB ?) ORDER BY ord DESC LIMIT ?`)
        .all(localId, before?.ord ?? Number.MAX_SAFE_INTEGER, LOCAL_INTERRUPTION_PREFIX + "*", limit + 1) as { ord: number }[];
      const byOrd = db.prepare(fields + "ord = ?");
      const read = (ord: number) => projectHistoryRow(byOrd.get(localId, ord) as PersistedMessageRow, source, this.deps.tripwire, this.interruption);
      const rows: RemoteHistoryRow[] = [];
      // Reserve space for a turn opening even when the contiguous page is cut by bytes.
      let left = budget - (beforeMsgId ? 0 : REMOTE_TRANSCRIPT_ENTRY_MAX_BYTES);
      for (const { ord } of ords.slice(0, limit)) {
        const row = read(ord);
        if ((left -= size(row)) < 0) break;
        rows.push(row);
      }
      const hasOlder = rows.length < ords.length;
      const oldest = rows.reverse()[0];
      let turnOpening: RemoteHistoryRow | undefined;
      if (!beforeMsgId && hasOlder && oldest && !(oldest.message.kind === "text" && oldest.message.role === "user")) {
        const start = (db.prepare(TURN_OPENING_ORD_SQL).get(localId, oldest.ord) ??
          db.prepare(TURN_OPENING_ANY_USER_ORD_SQL).get(localId, oldest.ord)) as { ord: number } | undefined;
        if (start) {
          const candidate = read(start.ord), m = candidate.message;
          if (((m.kind === "text" && m.role === "user") || (m.kind === "omitted" && m.userTurn)) && !m.steeredTurnId)
            turnOpening = candidate;
        }
      }
      if (!allowed()) return null;
      const { cursor } = this.watch(scope, chatId, localId, allowed);
      return RemoteHistoryResultSchema.parse({ chatId, rows, ...(!beforeMsgId && { cursor }), hasOlder, ...(turnOpening && { turnOpening }) });
    })();
  }

  changes(scope: Scope, { chatId, since }: RemoteHistoryChangesParams, allowed: () => boolean): RemoteChatHistoryChanges | null {
    const source = allowed() && this.deps.resolve(scope.nativeWorkspaceId, chatId, scope.workspaceId);
    if (!source) return null;
    const watch = this.watches.get(chatId);
    if (!watch || !this.same(watch, scope, source.localId) || !watch.current()) return { chatId, reset: true };
    const db = openZerosDb();
    flushStreamingChatMessages(source.localId);
    this.deps.tripwire.refresh();
    return db.transaction((): RemoteChatHistoryChanges | null => {
      const start = since === watch.cursor ? watch.changes.length : watch.changes.findIndex(change => change.before === since);
      if (start < 0) return { chatId, reset: true };
      const rows: RemoteHistoryRow[] = [];
      watch.changes.splice(0, start);
      const changed = [...watch.changes];
      const last = new Map(changed.map(({ msgId }, i) => [msgId, i]));
      const get = db.prepare(fields + "msg_id = ?");
      let left = budget, cursor = watch.cursor;
      for (const [i, { msgId, before }] of changed.entries()) {
        if (last.get(msgId) !== i) continue;
        const value = get.get(source.localId, msgId) as PersistedMessageRow | undefined;
        if (!value) return { chatId, reset: true };
        const row = projectHistoryRow(value, source, this.deps.tripwire, this.interruption);
        if (rows.length === REMOTE_HISTORY_MAX_ROWS || (left -= size(row)) < 0) {
          cursor = before;
          break;
        }
        rows.push(row);
      }
      if (!allowed()) return null;
      return RemoteHistoryChangesResultSchema.parse({ chatId, rows, cursor, more: cursor !== watch.cursor });
    })();
  }
}
