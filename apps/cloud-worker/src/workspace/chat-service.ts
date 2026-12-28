// Response shapes follow engine/workspace/service.ts at 4baf69ec. Only the
// shared protocol is imported by the worker; Local remains a separate runtime.
import type { CloudV2PromptDelivery } from "@zeros/protocol/cloud-v2-prompts";
import { CloudV2MessageRowSchema } from "@zeros/protocol/cloud-v2-relay";
import { coerceChat } from "../sessions/chat-history";
import { ExpectedHistorySchema, type CutGuard, type ResetUndo, type SessionStore, type WindowCursor } from "../sessions/session-store";
import { reqString, unsupported, WorkspaceError, type WorkspaceScope } from "./scope";
import { resettableSpan } from "@zeros/protocol/turns";
import { TurnService } from "./turns";
import { randomUUID } from "node:crypto";

const AGENT_NAMES = { codex: "Codex", claude: "Claude", cursor: "Cursor" } as const;

export const UNSUPPORTED_CHAT_OPS = [
  "messages.clear",
] as const;

export interface ChatMutationOptions {
  historyReplacement?: () => boolean;
  mutate?: <T>(chatId: string, resetContext: boolean, action: () => Promise<T>, guard?: CutGuard) => Promise<T>;
  switchIdleAgent?: (chatId: string, action: () => Promise<boolean>) => Promise<boolean>;
  files?: <T>(action: () => Promise<T>) => Promise<T>;
}

export class ChatService {
  constructor(private readonly store: SessionStore, private readonly scope: WorkspaceScope, private readonly closeChat: (chatId: string) => Promise<void>,
    private readonly turns = new TurnService(store, scope), private readonly mutations: ChatMutationOptions = {}) {}

  private guard(params: Record<string, unknown>, fromMsgId: string): CutGuard | undefined {
    if (params.expectedHistory === undefined) return;
    const expected = ExpectedHistorySchema.safeParse(params.expectedHistory);
    if (!expected.success) throw new WorkspaceError("VALIDATION_FAILED", "Invalid expected chat history.");
    return { fromMsgId, expected: expected.data };
  }

  private mutate<T>(chatId: string, resetContext: boolean, action: () => Promise<T>, guard?: CutGuard): Promise<T> {
    if (resetContext && !this.mutations.historyReplacement?.()) return unsupported();
    if (this.mutations.mutate) return this.mutations.mutate(chatId, resetContext, action, guard);
    return this.closeChat(chatId).then(action);
  }

  private files<T>(action: () => Promise<T>): Promise<T> { return this.mutations.files ? this.mutations.files(action) : action(); }

  async acceptEdit(delivery: CloudV2PromptDelivery) {
    const { chatId, userMessageId } = delivery.payload;
    const edit = this.store.pendingEdit(chatId, userMessageId);
    if (edit?.rollbackFailed) throw new WorkspaceError("WORKSPACE_UNAVAILABLE", "Couldn’t undo the reset");
    if (!edit) throw new WorkspaceError("CHAT_HISTORY_CHANGED", "This conversation changed. Reload it before editing.");
    try {
      await this.handle("turns.reset", { chatId, turnId: edit.turnId, edit: true,
        expectedHistory: { ...edit.expected, sequence: delivery.receipt.sequence },
        mode: edit.files ? "filesAndTranscript" : "transcriptOnly" }, undefined, delivery);
    } catch (error) {
      if (error instanceof WorkspaceError) await this.store.update(chatId, draft => {
        const pending = draft.pendingEdits?.find(item => item.id === userMessageId);
        if (pending && error.message === "Couldn’t undo the reset") pending.rollbackFailed = true;
        else draft.pendingEdits = draft.pendingEdits?.filter(item => item.id !== userMessageId);
      });
      throw error;
    }
    const entry = this.store.receipt(chatId, `outbox:${userMessageId}`);
    if (!entry) throw new WorkspaceError("CHAT_HISTORY_CHANGED", "This conversation changed. Reload it before editing.");
    return entry;
  }

  async handle(op: string, params: Record<string, unknown>, client?: { cutRevision?: boolean }, delivery?: CloudV2PromptDelivery): Promise<unknown> {
    this.scope.assertId(params.workspaceId);
    if (params.folder !== undefined) this.scope.folder(params.folder);
    const number = (key: string): number | undefined => typeof params[key] === "number" && Number.isFinite(params[key]) ? params[key] : undefined;
    const chatId = () => reqString(params, "chatId");
    switch (op) {
      case "turns.get": case "turns.list": case "turns.diff": case "turns.commits": return this.turns.handle(op, params);
      case "turns.reset": {
        const id = chatId(), turnId = reqString(params, "turnId"), mode = params.mode ?? "filesAndTranscript";
        if (mode === "prepareEdit") {
          if (!this.mutations.historyReplacement?.()) return unsupported();
          const expected = { revision: this.store.historyRevision(id), userRevision: this.store.userRevision(id),
            lastMsgId: reqString(params, "lastMsgId"), sequence: "0" };
          const replacementId = `edit-v1-${randomUUID()}`;
          // Only the matching accepted delivery can consume this intent. No history or files change here.
          await this.store.update(id, draft => {
            if (!this.store.checkCut(id, turnId, expected))
              throw new WorkspaceError("CHAT_HISTORY_CHANGED", "This conversation changed. Reload it before editing.");
            draft.pendingEdits = [...(draft.pendingEdits ?? []), { id: replacementId, turnId, expected, files: params.files === true }].slice(-5);
          });
          return { replacementId };
        }
        if (mode === "editResult") {
          const key = reqString(params, "replacementId");
          // The HTTPS receipt may beat delivery. Wait for the worker's own durable decision.
          const waiting = () => {
            const edit = this.store.pendingEdit(id, key);
            return edit && !edit.rollbackFailed;
          };
          if (waiting()) await new Promise<void>(resolve => {
            const done = () => { clearTimeout(timer); unsubscribe(); resolve(); };
            const timer = setTimeout(done, 15_000);
            const unsubscribe = this.store.onChange(change => {
              if (change.chatId === id && !waiting()) done();
            });
          });
          if (this.store.pendingEdit(id, key)?.rollbackFailed) throw new WorkspaceError("WORKSPACE_UNAVAILABLE", "Couldn’t undo the reset");
          return this.store.editResult(id, key) ?? {};
        }
        if (!["filesAndTranscript", "filesOnly", "transcriptOnly"].includes(String(mode)))
          throw new WorkspaceError("VALIDATION_FAILED", "Invalid turn reset mode.");
        const truncate = mode !== "filesOnly";
        const editing = truncate && params.edit === true;
        const guard = this.guard(params, turnId);
        if (guard && delivery) guard.preserveQueue = true;
        if (guard && !truncate) throw new WorkspaceError("VALIDATION_FAILED", "A history check requires a transcript reset.");
        const replay = () => {
          const saved = guard && this.store.previousReset(id, turnId, guard.expected, mode === "transcriptOnly");
          if (!saved) throw new WorkspaceError("VALIDATION_FAILED", "This turn is no longer available.");
          return { applied: [], conflicts: [], skipped: [], ...saved.outcomes, resetId: saved.resetId, resetPaths: saved.paths,
            truncated: 0, preResetSnapshot: saved.snapshot, postResetSnapshot: saved.postSnapshot };
        };
        if (guard && (!this.store.checkCut(id, turnId, guard.expected) || !editing && !this.store.turnRecord(id, turnId))) return replay();
        return this.mutate(id, truncate, async () => {
          const turn = this.store.turnRecord(id, turnId);
          if (editing && !turn && !delivery) {
            const truncated = await this.store.truncateMessages(id, turnId, guard?.expected);
            return { applied: [], conflicts: [], skipped: [], resetId: "", resetPaths: [], truncated, preResetSnapshot: null };
          }
          // A duplicate may have waited for the first reset to finish.
          if (!turn && !delivery || truncate && !this.store.history(id).some(row => row.msgId === turnId)) return replay();
          const span = !turn ? [] : resettableSpan(this.store.turnRecords(id, { resettableOnly: true }).filter(item => item.ord >= turn.ord).sort((a, b) => a.ord - b.ord));
          const resetPaths = [...new Set(span.flatMap(item => item.files.map(file => file.path)))];
          return this.files(async () => {
            const resetUuid = randomUUID();
            const resetId = `reset-${resetUuid}`;
            let result: Awaited<ReturnType<TurnService["reset"]>> = {
              applied: [], conflicts: [], skipped: [], preResetSnapshot: null, postResetSnapshot: null };
            const reset: ResetUndo = {
              ...(editing && { replacementId: delivery?.payload.userMessageId ?? randomUUID() }),
              resetId, snapshot: null, postSnapshot: null, paths: resetPaths, rows: [], turns: [],
              ...(guard ? { expectedHistory: guard.expected, ...(mode === "transcriptOnly" ? { transcriptOnly: true } : {}) } : {}) };
            const apply = async () => {
              if (mode === "transcriptOnly" || !turn) return;
              result = await this.turns.reset(id, resetUuid, span);
              if (guard) reset.outcomes = { applied: result.applied, conflicts: result.conflicts, skipped: result.skipped };
              reset.paths = result.undoPaths ?? [];
              reset.snapshot = result.preResetSnapshot;
              reset.postSnapshot = result.postResetSnapshot;
            };
            if (!guard) await apply();
            let truncated;
            try { truncated = await this.store.saveReset(id, reset, truncate ? turnId : undefined, guard ? apply : undefined, delivery); }
            catch (error) {
              if (delivery && reset.snapshot) {
                const undone = await this.turns.undo(reset.snapshot, reset.paths, reset.postSnapshot, span).catch(() => null);
                if (!undone || undone.some(row => row.result === "skipped" || row.result === "conflict"))
                  throw new WorkspaceError("WORKSPACE_UNAVAILABLE", "Couldn’t undo the reset");
              }
              throw error;
            }
            await this.turns.prune(id).catch(() => {});
            return { ...result, resetId, resetPaths: reset.paths, truncated, ...(editing && { replacementId: reset.replacementId }) };
          });
        }, guard);
      }
      case "turns.undoReset": {
        const resetId = reqString(params, "resetId"), saved = this.store.resetRecord(resetId);
        if (!saved) return { restored: [], transcriptRestored: false, messagesRestored: 0 };
        const guard = this.store.editUndoGuard(saved.chatId, saved.record, params.sequence);
        if (saved.record.replacementId && !guard) return { restored: [], transcriptRestored: false, messagesRestored: 0 };
        return this.mutate(saved.chatId, !!saved.record.rows.length, () => this.files(async () => {
          const current = this.store.resetRecord(resetId);
          if (!current) return { restored: [], transcriptRestored: false, messagesRestored: 0 };
          const { record, chatId: id } = current;
          let restored: Awaited<ReturnType<TurnService["undo"]>> = [];
          const result = await this.store.undoReset(id, resetId, async () => {
            if (record.snapshot) restored = await this.turns.undo(record.snapshot, record.paths, record.postSnapshot,
              record.turns.length ? record.turns : this.store.turnRecords(id, { resettableOnly: true }));
          });
          await this.turns.prune(id).catch(() => {});
          return { restored, ...result, chatId: id };
        }), guard);
      }
      case "messages.truncateFrom": {
        const id = chatId(), from = reqString(params, "fromMsgId");
        const guard = this.guard(params, from);
        if (guard && !this.store.checkCut(id, from, guard.expected)) return { removed: 0 };
        return this.mutate(id, true, async () => {
          const removed = await this.store.truncateMessages(id, from, guard?.expected);
          await this.turns.prune(id).catch(() => {});
          return { removed };
        }, guard);
      }
      case "chats.list": return { ...this.store.list(), chatFeed: this.store.chatFeed() };
      case "chats.changes": {
        const epoch = reqString(params, "epoch"), after = params.after;
        if (typeof after !== "number" || !Number.isSafeInteger(after) || after < 0) throw new WorkspaceError("VALIDATION_FAILED", "Invalid chat change number.");
        return this.store.chatChangesSince(epoch, after);
      }
      case "chats.titleSeeds": return { seeds: this.store.titleSeeds(Array.isArray(params.chatIds) ? params.chatIds.filter((id): id is string => typeof id === "string") : []) };
      case "chats.summariesForFolder": this.scope.folder(reqString(params, "folder")); return { summaries: this.store.summariesForFolder(this.scope.root, typeof params.excludeChatId === "string" ? params.excludeChatId : undefined) };
      case "chats.upsert": {
        const chat = this.chat(params.chat);
        if (chat) await this.store.upsert(chat);
        return { ok: true };
      }
      case "chats.bulkUpsert": {
        const raw = Array.isArray(params.chats) ? params.chats : [];
        if (raw.length > 5000) throw new WorkspaceError("VALIDATION_FAILED", "Too many chats in one request.");
        const chats = raw.map((value) => this.chat(value)).filter((value) => value !== null);
        // Validate all identities/tombstones before changing any metadata.
        for (const chat of chats) if (this.store.metadata(chat.id)?.chat === null) throw new WorkspaceError("WORKSPACE_NOT_FOUND", "Cloud conversation was deleted.");
        for (const chat of chats) await this.store.upsert(chat);
        return { ok: true };
      }
      case "chats.delete": {
        const id = reqString(params, "id");
        await this.closeChat(id);
        await this.store.delete(id);
        await this.turns.deleteChatSnapshots(id).catch(() => {});
        return { ok: true };
      }
      case "messages.window": {
        const id = chatId(), before = number("before"), maxBytes = this.partBytes(params);
        const extra = { ...(this.mutations.historyReplacement?.() ? {
          historyState: this.store.historyState(id), ...(client?.cutRevision ? { cutRevision: true, userRevision: this.store.userRevision(id) } : {}),
        } : {}),
          // The latest window holds every transcript change up to this number; messages.changes continues from it.
          ...(before === undefined ? { messageFeed: this.store.messageFeed(id) } : {}) };
        // A reader that bounds its replies gets parts; any other reply is unchanged.
        if (maxBytes !== undefined) return { ...this.store.boundedWindow(id, { limit: number("limit"), before }, maxBytes - Buffer.byteLength(JSON.stringify(extra))), ...extra };
        return { ...this.store.window(id, number("limit"), before), ...extra };
      }
      case "messages.windowPart": {
        const id = chatId(), maxBytes = this.partBytes(params), cursor = this.cursor(params);
        if (maxBytes === undefined) throw new WorkspaceError("VALIDATION_FAILED", "Invalid window part.");
        return this.store.windowPart(id, cursor, maxBytes) ?? { reset: true };
      }
      case "messages.rowPart": {
        const id = chatId(), maxBytes = this.partBytes(params), offset = number("offset"), after = number("after");
        if (maxBytes === undefined || offset === undefined || !Number.isSafeInteger(offset) || offset < 0 || after === undefined || !Number.isSafeInteger(after) || after < 0)
          throw new WorkspaceError("VALIDATION_FAILED", "Invalid row part.");
        return this.store.rowPart(id, reqString(params, "msgId"), offset, { epoch: reqString(params, "epoch"), after }, maxBytes) ?? { reset: true };
      }
      case "messages.changes": {
        const id = chatId(), epoch = reqString(params, "epoch"), after = params.after;
        if (typeof after !== "number" || !Number.isSafeInteger(after) || after < 0) throw new WorkspaceError("VALIDATION_FAILED", "Invalid message change number.");
        // History state is negotiated exactly as for messages.window, so a rebuilt window carries the same field.
        return { ...this.store.messageChangesSince(id, epoch, after, number("limit"), this.partBytes(params)),
          ...(this.mutations.historyReplacement?.() ? { historyState: this.store.historyState(id),
            ...(client?.cutRevision ? { userRevision: this.store.userRevision(id) } : {}) } : {}) };
      }
      case "messages.search": return this.store.search(params.query, params.limit, params.chatId === undefined ? undefined : chatId());
      case "messages.windowOlder": {
        const id = chatId(), beforeMsgId = reqString(params, "beforeMsgId"), maxBytes = this.partBytes(params);
        const extra = this.mutations.historyReplacement?.() ? { historyState: this.store.historyState(id) } : {};
        if (maxBytes !== undefined) return { ...this.store.boundedWindow(id, { limit: number("limit"), beforeMsgId }, maxBytes - Buffer.byteLength(JSON.stringify(extra))), ...extra };
        return { ...this.store.older(id, beforeMsgId, number("limit")), ...extra };
      }
      case "messages.import": {
        const id = chatId();
        if (!this.store.metadata(id)?.chat) throw new WorkspaceError("WORKSPACE_NOT_FOUND", "Unknown chat.");
        return { ok: true, imported: await this.store.importMessages(id, Array.isArray(params.messages) ? params.messages : []) };
      }
      case "chats.setComposerMode": {
        if (params.mode !== "code") return unsupported();
        const id = chatId();
        const expected = params.expectedRevision;
        if (expected !== undefined && (typeof expected !== "number" || !Number.isSafeInteger(expected) || expected < 0))
          throw new WorkspaceError("VALIDATION_FAILED", "Invalid composer mode revision.");
        if (!this.store.metadata(id)) {
          const initial = this.chat(params.initialChat);
          if (initial?.id === id && !initial.archived && initial.kind !== "terminal" && (expected === undefined || expected === 0)) await this.store.upsert(initial);
        }
        const chat = this.store.metadata(id)?.chat;
        this.scope.folder(params.folder);
        if (!chat || chat.archived || chat.kind === "terminal")
          throw new WorkspaceError("WORKSPACE_NOT_FOUND", "The conversation workspace changed.");
        if (expected !== undefined && expected !== chat.composerModeRevision) throw new WorkspaceError("VALIDATION_FAILED", "Composer mode changed. Reload the conversation.");
        return { mode: "code", revision: chat.composerModeRevision };
      }
      case "chats.clearProviderIdentity": {
        const id = chatId(), agentId = reqString(params, "agentId"), resumeId = reqString(params, "resumeId");
        const chat = this.store.metadata(id)?.chat;
        if (!chat || chat.agentId !== agentId || (chat.providerBinding?.resumeId ?? chat.sessionId) !== resumeId) return { ok: false };
        await this.closeChat(id);
        await this.store.update(id, (draft) => {
          draft.nativeSessionId = undefined;
          draft.chat!.sessionId = null; draft.chat!.providerBinding = null; draft.chat!.providerMetadata = null;
        });
        return { ok: true };
      }
      case "chats.switchAgent": {
        const id = chatId(), fromAgentId = reqString(params, "fromAgentId"), agentId = reqString(params, "agentId");
        const agentName = AGENT_NAMES[agentId as keyof typeof AGENT_NAMES];
        if (!agentName) throw new WorkspaceError("VALIDATION_FAILED", "Unknown agent.");
        const model = params.model === undefined || params.model === null ? null : reqString(params, "model");
        const effort = typeof params.effort === "string" ? params.effort : "";
        const row = params.message === undefined ? undefined : CloudV2MessageRowSchema.safeParse(params.message);
        if (row && !row.success) throw new WorkspaceError("VALIDATION_FAILED", "Invalid switch message.");
        const chat = this.store.metadata(id)?.chat;
        if (!chat || chat.archived || chat.kind === "terminal") throw new WorkspaceError("WORKSPACE_NOT_FOUND", "Unknown chat.");
        if (chat.agentId !== fromAgentId) return { ok: false };
        if (this.store.hasPendingInput(id)) throw new WorkspaceError("VALIDATION_FAILED", "Send or remove queued messages before switching agent.");
        if (this.store.running(id)) throw new WorkspaceError("VALIDATION_FAILED", "Wait for this conversation to finish before switching agent.");
        const commit = () => this.store.switchAgent(id, { fromAgentId, agentId, agentName, model, effort, fast: params.fast === true, speed: params.speed === "ultrafast" && agentId === "codex" ? "ultrafast" : undefined, row: row?.data });
        return { ok: await (this.mutations.switchIdleAgent ? this.mutations.switchIdleAgent(id, commit) : commit()) };
      }
      default: return unsupported();
    }
  }

  /** A reader's per-reply byte budget: at least 64 KiB, so every part makes progress. */
  private partBytes(params: Record<string, unknown>): number | undefined {
    const value = params.maxBytes;
    return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? Math.max(64 * 1024, value) : undefined;
  }

  private cursor(params: Record<string, unknown>): WindowCursor {
    const [start, end, after] = [params.start, params.end, params.after];
    if (![start, end, after].every(value => typeof value === "number" && Number.isSafeInteger(value) && value >= 0))
      throw new WorkspaceError("VALIDATION_FAILED", "Invalid window position.");
    return { start: start as number, end: end as number, after: after as number, epoch: reqString(params, "epoch") };
  }

  /** A chat belongs to the whole workspace. An app that doesn't know its several repositories yet names the first one's
   * folder: kept as the chat's own, that would take the chat out of the workspace once the app knows them. */
  private chat(raw: unknown) {
    const chat = coerceChat(raw);
    if (!chat) return null;
    this.scope.folder(chat.folder);
    return { ...chat, folder: this.scope.root, additionalDirectories: chat.additionalDirectories.map((dir) => this.scope.folder(dir)) };
  }
}
