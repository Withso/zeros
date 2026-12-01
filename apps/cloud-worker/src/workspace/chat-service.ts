// Response shapes follow engine/workspace/service.ts at 4baf69ec. Only the
// shared protocol is imported by the worker; Local remains a separate runtime.
import { CloudV2MessageRowSchema } from "@zeros/protocol/cloud-v2-relay";
import { coerceChat } from "../sessions/chat-history";
import { CHAT_EDIT_FIELDS, type ChatEditField, type ChatFieldEdit, type SessionStore } from "../sessions/session-store";
import { reqString, unsupported, WorkspaceError, type WorkspaceScope } from "./scope";
import { TurnService } from "./turns";
import { randomUUID } from "node:crypto";

const AGENT_NAMES = { codex: "Codex", claude: "Claude", cursor: "Cursor" } as const;

export const UNSUPPORTED_CHAT_OPS = [
  "messages.clear",
] as const;

export interface ChatMutationOptions {
  historyReplacement?: () => boolean;
  mutate?: <T>(chatId: string, resetContext: boolean, action: () => Promise<T>) => Promise<T>;
  switchIdleAgent?: (chatId: string, action: () => Promise<boolean>) => Promise<boolean>;
  files?: <T>(action: () => Promise<T>) => Promise<T>;
}

export class ChatService {
  constructor(private readonly store: SessionStore, private readonly scope: WorkspaceScope, private readonly closeChat: (chatId: string) => Promise<void>,
    private readonly turns = new TurnService(store, scope), private readonly mutations: ChatMutationOptions = {}) {}

  private mutate<T>(chatId: string, resetContext: boolean, action: () => Promise<T>): Promise<T> {
    if (resetContext && !this.mutations.historyReplacement?.()) return unsupported();
    if (this.mutations.mutate) return this.mutations.mutate(chatId, resetContext, action);
    return this.closeChat(chatId).then(action);
  }

  private files<T>(action: () => Promise<T>): Promise<T> { return this.mutations.files ? this.mutations.files(action) : action(); }

  async handle(op: string, params: Record<string, unknown>): Promise<unknown> {
    this.scope.assertId(params.workspaceId);
    if (params.folder !== undefined) this.scope.folder(params.folder);
    const number = (key: string): number | undefined => typeof params[key] === "number" && Number.isFinite(params[key]) ? params[key] : undefined;
    const chatId = () => reqString(params, "chatId");
    switch (op) {
      case "turns.get": case "turns.list": case "turns.diff": case "turns.commits": return this.turns.handle(op, params);
      case "turns.reset": {
        const id = chatId(), turnId = reqString(params, "turnId"), mode = params.mode ?? "filesAndTranscript";
        if (!["filesAndTranscript", "filesOnly", "transcriptOnly"].includes(String(mode)))
          throw new WorkspaceError("VALIDATION_FAILED", "Invalid turn reset mode.");
        const truncate = mode !== "filesOnly";
        return this.mutate(id, truncate, async () => {
          const turn = this.store.turnRecord(id, turnId);
          if (!turn || truncate && !this.store.history(id).some(row => row.msgId === turnId))
            throw new WorkspaceError("VALIDATION_FAILED", "This turn is no longer available.");
          const span = this.store.turnRecords(id, { resettableOnly: true }).filter(item => item.ord >= turn.ord).sort((a, b) => a.ord - b.ord);
          const resetPaths = [...new Set(span.flatMap(item => item.files.map(file => file.path)))];
          return this.files(async () => {
            const resetUuid = randomUUID();
            const result = mode === "transcriptOnly" ? { applied: [], conflicts: [], skipped: [], preResetSnapshot: null, postResetSnapshot: null }
              : await this.turns.reset(id, resetUuid, span);
            const resetId = `reset-${resetUuid}`;
            const truncated = await this.store.saveReset(id, { resetId, snapshot: result.preResetSnapshot,
              postSnapshot: result.postResetSnapshot, paths: resetPaths, rows: [], turns: [] }, truncate ? turnId : undefined);
            await this.turns.prune(id).catch(() => {});
            return { ...result, resetId, resetPaths, truncated };
          });
        });
      }
      case "turns.undoReset": {
        const resetId = reqString(params, "resetId"), saved = this.store.resetRecord(resetId);
        if (!saved) return { restored: [], transcriptRestored: false, messagesRestored: 0 };
        return this.mutate(saved.chatId, !!saved.record.rows.length, () => this.files(async () => {
          const current = this.store.resetRecord(resetId);
          if (!current) return { restored: [], transcriptRestored: false, messagesRestored: 0 };
          const { record, chatId: id } = current;
          const restored = record.snapshot ? await this.turns.undo(record.snapshot, record.paths, record.postSnapshot) : [];
          const result = await this.store.undoReset(id, resetId);
          await this.turns.prune(id).catch(() => {});
          return { restored, ...result, chatId: id };
        }));
      }
      case "messages.truncateFrom": {
        const id = chatId(), from = reqString(params, "fromMsgId");
        return this.mutate(id, true, async () => {
          const removed = await this.store.truncateMessages(id, from);
          await this.turns.prune(id).catch(() => {});
          return { removed };
        });
      }
      case "chats.list": return { ...this.store.list(), chatFeed: this.store.chatFeed() };
      case "chats.changes": {
        const epoch = reqString(params, "epoch"), after = params.after;
        if (typeof after !== "number" || !Number.isSafeInteger(after) || after < 0) throw new WorkspaceError("VALIDATION_FAILED", "Invalid chat change number.");
        return this.store.chatChangesSince(epoch, after);
      }
      case "chats.titleSeeds": return { seeds: this.store.titleSeeds(Array.isArray(params.chatIds) ? params.chatIds.filter((id): id is string => typeof id === "string") : []) };
      case "chats.summariesForFolder": return { summaries: this.store.summariesForFolder(this.scope.folder(reqString(params, "folder")), typeof params.excludeChatId === "string" ? params.excludeChatId : undefined) };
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
      case "chats.edit": {
        const raw = Array.isArray(params.chats) ? params.chats : [];
        if (raw.length > 500) throw new WorkspaceError("VALIDATION_FAILED", "Too many chat edits in one request.");
        // Each entry is validated and settled on its own: one bad or refused entry never holds back another.
        const outcomes = [];
        for (const value of raw) {
          let parsed: ReturnType<ChatService["fieldEdit"]>;
          // A directory outside the workspace is as malformed as a bad field.
          try { parsed = this.fieldEdit(value); } catch { parsed = null; }
          if (!parsed) { outcomes.push({ status: "invalid" as const }); continue; }
          try { outcomes.push(await this.store.editChat(parsed.id, parsed.edit)); }
          catch (error) {
            // An unreadable chat will not take the edit later either; anything else (a failed save) may.
            outcomes.push({ status: error instanceof WorkspaceError ? "invalid" as const : "failed" as const });
          }
        }
        return { outcomes };
      }
      case "chats.delete": {
        const id = reqString(params, "id");
        await this.closeChat(id);
        await this.store.delete(id);
        await this.turns.deleteChatSnapshots(id).catch(() => {});
        return { ok: true };
      }
      case "messages.window": {
        const id = chatId(), before = number("before");
        return { ...this.store.window(id, number("limit"), before), ...(this.mutations.historyReplacement?.() ? { historyState: this.store.historyState(id) } : {}),
          // The latest window holds every transcript change up to this number; messages.changes continues from it.
          ...(before === undefined ? { messageFeed: this.store.messageFeed(id) } : {}) };
      }
      case "messages.changes": {
        const id = chatId(), epoch = reqString(params, "epoch"), after = params.after;
        if (typeof after !== "number" || !Number.isSafeInteger(after) || after < 0) throw new WorkspaceError("VALIDATION_FAILED", "Invalid message change number.");
        // History state is negotiated exactly as for messages.window, so a rebuilt window carries the same field.
        return { ...this.store.messageChangesSince(id, epoch, after, number("limit")),
          ...(this.mutations.historyReplacement?.() ? { historyState: this.store.historyState(id) } : {}) };
      }
      case "messages.search": return this.store.search(params.query, params.limit, params.chatId === undefined ? undefined : chatId());
      case "messages.windowOlder": {
        const id = chatId();
        return { ...this.store.older(id, reqString(params, "beforeMsgId"), number("limit")), ...(this.mutations.historyReplacement?.() ? { historyState: this.store.historyState(id) } : {}) };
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
        if (!chat || chat.archived || chat.kind === "terminal" || this.scope.folder(params.folder) !== chat.folder)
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
        const commit = () => this.store.switchAgent(id, { fromAgentId, agentId, agentName, model, effort, fast: params.fast === true, row: row?.data });
        return { ok: await (this.mutations.switchIdleAgent ? this.mutations.switchIdleAgent(id, commit) : commit()) };
      }
      default: return unsupported();
    }
  }

  /** One `chats.edit` entry, or null when it is malformed. */
  private fieldEdit(raw: unknown): { id: string; edit: ChatFieldEdit } | null {
    const entry = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
    const nullableString = (value: unknown) => value === null || typeof value === "string";
    if (typeof entry.id !== "string" || !entry.id || entry.id.length > 256) return null;
    if (typeof entry.writer !== "string" || !entry.writer || entry.writer.length > 128) return null;
    if (!Number.isSafeInteger(entry.sequence) || (entry.sequence as number) < 0) return null;
    if (typeof entry.updatedAt !== "number" || !Number.isFinite(entry.updatedAt) || entry.updatedAt < 0) return null;
    // No fields is a touch: only the time moves.
    if (!Array.isArray(entry.fields) || entry.fields.some(field => !(CHAT_EDIT_FIELDS as readonly unknown[]).includes(field))) return null;
    const fields = [...new Set(entry.fields)] as ChatEditField[];
    const values: Record<string, unknown> = {};
    for (const field of fields) {
      const value = entry[field];
      const ok = field === "pinned" || field === "archived" || field === "fast" ? typeof value === "boolean"
        : field === "additionalDirectories" ? Array.isArray(value) && value.every(dir => typeof dir === "string")
        : field === "title" || field === "effort" || field === "permissionMode" ? typeof value === "string"
        : nullableString(value);
      if (!ok) return null;
      values[field] = field === "additionalDirectories" ? (value as string[]).map(dir => this.scope.folder(dir)) : value;
    }
    if (fields.includes("agentId") && values.agentId !== null && !AGENT_NAMES[values.agentId as keyof typeof AGENT_NAMES]) return null;
    const expect = entry.expect && typeof entry.expect === "object" ? entry.expect as Record<string, unknown> : undefined;
    if (expect && ((expect.agentId !== undefined && !nullableString(expect.agentId)) || (expect.model !== undefined && !nullableString(expect.model)))) return null;
    return { id: entry.id, edit: { writer: entry.writer, sequence: entry.sequence as number, fields, updatedAt: entry.updatedAt, values: values as ChatFieldEdit["values"],
      ...(expect ? { expect: { ...(expect.agentId !== undefined ? { agentId: expect.agentId as string | null } : {}),
        ...(expect.model !== undefined ? { model: expect.model as string | null } : {}) } } : {}) } };
  }

  private chat(raw: unknown) {
    const chat = coerceChat(raw);
    return chat ? { ...chat, folder: this.scope.folder(chat.folder), additionalDirectories: chat.additionalDirectories.map((dir) => this.scope.folder(dir)) } : null;
  }
}
