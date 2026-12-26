import type { EventEmitter } from "node:events";
import { LocalOrchestrationError, type LocalChatSummary, type LocalWorkspaceSummary } from "@zeros/protocol/local-orchestration";
import { workspaceEventBatch, type WorkspaceAction, type WorkspaceMessages, type WorkspaceMessage, type WorkspaceStatus, executeWorkspaceTool, workspaceTextMessage, WorkspaceToolError, type WorkspaceBackend } from "@zeros/protocol/workspace-tools";
import { logCallFault } from "../agents/call-fault";
import { openZerosDb } from "../db/index";
import { localMessageOrigin } from "../db/local-orchestration";
import { flushStreamingChatMessages, listChatMessagesAfterOrd } from "../db/messages";
import { recordChanges } from "../db/session-records";

export function localTools(scope: { chatId: string; workspaceId: string; writable: boolean }, raw: unknown,
  run: WorkspaceBackend["run"], signal?: AbortSignal, elsewhere?: WorkspaceBackend["elsewhere"]) {
  const guard = async <T>(read: () => T | Promise<T>) => {
    try { return await read(); }
    catch (error) {
      if (error instanceof LocalOrchestrationError)
        throw new WorkspaceToolError(error.code, error.message, error.options.retryable);
      throw error;
    }
  };
  return executeWorkspaceTool({
    placement: "local", sessionId: scope.chatId, workspaceId: scope.workspaceId, writable: scope.writable,
    run: (action, abort) => guard(() => run(action, abort)),
    ...(elsewhere && { elsewhere: (action, abort) => guard(() => elsewhere(action, abort)) }),
    fault: logCallFault,
  }, raw, signal);
}

export function localPage(items: unknown[], { offset = 0, limit = 20 }: { offset?: number; limit?: number }) {
  return { items: items.slice(offset, offset + limit), hasMore: items.length > offset + limit };
}

export function workspaceInfo(row: Pick<LocalWorkspaceSummary, "workspaceId" | "link" | "name" | "branch">, state: string) {
  return { workspaceId: row.workspaceId, name: row.name, link: row.link, branch: row.branch, state };
}

export function sessionInfo(row: Pick<LocalChatSummary, "chatId" | "workspaceId" | "link" | "title" | "agent">) {
  return { sessionId: row.chatId, workspaceId: row.workspaceId, name: row.title, agent: row.agent, link: row.link };
}

export function sessionMessages(chat: string, input: { messageId: string }): WorkspaceMessage;
export function sessionMessages(chat: string, input: { after?: string; limit?: number }): WorkspaceMessages;
export function sessionMessages(chat: string, input: { after?: string; limit?: number; messageId?: string }): WorkspaceMessage | WorkspaceMessages;
export function sessionMessages(chat: string, input: { after?: string; limit?: number; messageId?: string }) {
  const anchor = input.after ?? input.messageId;
  flushStreamingChatMessages(chat);
  const row = anchor ? openZerosDb().prepare("SELECT ord FROM chat_messages WHERE chat_id=? AND msg_id=?")
    .get(chat, anchor) as { ord: number } | undefined : undefined;
  if (anchor && !row) throw new WorkspaceToolError("NOT_FOUND", "Message not found.");
  const limit = input.messageId ? 1 : input.limit ?? 20;
  const rows = listChatMessagesAfterOrd(chat, (row?.ord ?? 0) - (input.messageId ? 1 : 0), limit);
  const items = rows.flatMap(r => {
    if (r.kind !== "text") return [];
    const origin = localMessageOrigin(chat, r.msgId);
    if (origin?.kind === "zeros") return [];
    const message = workspaceTextMessage(r.msgId, JSON.parse(r.payload), r.createdAt, origin?.senderChatId ?? null);
    return message ? [message] : [];
  });
  if (input.messageId) {
    if (!items[0]) throw new WorkspaceToolError("NOT_FOUND", "Text message not found.");
    return items[0];
  }
  return { items, hasMore: rows.length === limit, after: rows.at(-1)?.msgId ?? input.after ?? null };
}

export function waitForSessionEvent(
  events: EventEmitter, input: Extract<WorkspaceAction, { operation: "events.next" }>["input"],
  read: () => WorkspaceStatus, signal?: AbortSignal,
) {
  const { cursor, timeoutMs = 0 } = input;
  const { sessionId } = cursor;
  const snapshot = () => {
    const status = read();
    const page = sessionMessages(sessionId, { after: cursor.after ?? undefined, limit: 20 });
    return workspaceEventBatch(cursor, status, recordChanges(sessionId, cursor.sequence), page);
  };
  // No asynchronous gap between reading the Local store and installing the listener.
  const first = snapshot();
  if (!timeoutMs || first.changed || first.hasMore || first.messages.length || first.changes.length) return first;
  signal?.throwIfAborted();
  return new Promise<typeof first>((resolve, reject) => {
    const finish = () => {
      clearTimeout(timer);
      events.off("changed", onChange);
      signal?.removeEventListener("abort", finish);
      try { signal?.throwIfAborted(); resolve(snapshot()); } catch (error) { reject(error); }
    };
    const onChange = (chatId: string) => { if (chatId === sessionId) finish(); };
    const timer = setTimeout(finish, timeoutMs);
    events.on("changed", onChange);
    signal?.addEventListener("abort", finish, { once: true });
  });
}
