import {
  CLOUD_MCP_REMOVED_CODE,
  CLOUD_MCP_SIGN_IN_WAIT_CODE,
  CLOUD_MCP_TOOL_CALL_CODE,
  CloudMcpFailureSchema,
  mcpServerNameFromNote,
  type CloudMcpFailure,
} from "@zeros/protocol/cloud-v2-relay";
import type { AgentMessage } from "@zeros/protocol/agent-messages";
import { mcpGatewayServerKey } from "../../../../shared/mcp-tool-identity";
import { getSetting, setSetting } from "../../platform/settings";

/** Why a server's toast shows in a chat (B17). The engine records Local
 * chats' notices (`mcp.chatNotices.*`); a cloud chat's come from its
 * worker's coded notes in the transcript. */
export type McpChatToastReason = "sign-in-expired" | "sign-in-needed" | "key-rejected" | "failed" | "removed" | "account-changed";

export interface McpChatToast {
  /** `<server key>:<reason>`, unique in its chat. */
  key: string;
  /** Local: the server's gateway key. Cloud: its Zeros id. */
  serverKey: string;
  reason: McpChatToastReason;
  serverName: string;
  source: "local" | "cloud";
  /** A removed This computer server Undo can bring back. */
  restoreId?: string;
  repoRoot?: string;
  /** Local: the Zeros server a chat runs under a generated name (D49, B9). */
  serverId?: string;
  /** A cloud chat's failure, for the same Customize recovery as its note. */
  cloud?: CloudMcpFailure;
  /** The agent waits for it right now, and opening its link lets it go on. */
  waits?: true;
  /** A removed Zeros server the person may restore (cloudMcpAddBackAllowed). */
  canAddBack?: boolean;
}

export type McpChatToastAction = "Sign in" | "Fix" | "Retry" | "Add back";

/** One line, and the one action that fixes it (Cust-MCP-Chat #2, #5; Scope-2 #4).
 * A server that left with the account or organization has none: a new chat
 * brings what the account has now (D91). */
export function mcpChatToastCopy(toast: Pick<McpChatToast, "reason" | "serverName">): { text: string; action?: McpChatToastAction } {
  const name = toast.serverName;
  switch (toast.reason) {
    case "sign-in-expired":
      // D36: only a cloud chat's call waits for the server.
      return { text: `${name} needs you to sign in again. The chat waits for it.`, action: "Sign in" };
    case "sign-in-needed":
      return { text: `${name} needs you to sign in. The agent continued without it.`, action: "Sign in" };
    case "key-rejected":
      // Customize's Needs attention row for it reads "API key rejected" with Fix.
      return { text: `${name}’s API key was rejected. The agent continued without it.`, action: "Fix" };
    case "removed":
      return { text: `${name} was removed in Customize, so the agent can’t use it here.`, action: "Add back" };
    case "failed":
      return { text: `${name} didn’t respond. The agent continued without it.`, action: "Retry" };
    case "account-changed":
      return { text: `${name} stopped when your account or organization changed. Start a new chat to use it.` };
  }
}

const REASONS = new Set<McpChatToastReason>(["sign-in-expired", "sign-in-needed", "key-rejected", "failed", "removed", "account-changed"]);

/** A Local chat's notices as `mcp.chatNotices.list` returns them. */
export function localMcpChatToasts(result: unknown): McpChatToast[] {
  const notices = result && typeof result === "object" && Array.isArray((result as { notices?: unknown }).notices)
    ? (result as { notices: unknown[] }).notices : [];
  const toasts: McpChatToast[] = [];
  for (const raw of notices) {
    const notice = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
    const payload = notice.payload && typeof notice.payload === "object" ? notice.payload as Record<string, unknown> : {};
    const reason = notice.reason as McpChatToastReason;
    if (typeof notice.serverKey !== "string" || !REASONS.has(reason)) continue;
    const serverName = typeof payload.serverName === "string" && payload.serverName.trim()
      ? payload.serverName.trim().slice(0, 80) : notice.serverKey.replace(/_/g, " ");
    toasts.push({
      key: `${notice.serverKey}:${reason}`, serverKey: notice.serverKey, reason, serverName, source: "local",
      ...(typeof payload.restoreId === "string" ? { restoreId: payload.restoreId } : {}),
      ...(typeof payload.repoRoot === "string" ? { repoRoot: payload.repoRoot } : {}),
      ...(typeof payload.serverId === "string" && payload.serverId ? { serverId: payload.serverId } : {}),
    });
  }
  return toasts;
}

const RETRY_OP = "mcp.chatNotices.retry";

/** A Local chat's Retry (C5): the engine reconnects the server on whichever
 * gateway fronts it, This computer's or a workspace's organization one. An
 * engine without that reconnects This computer's servers, as before. False
 * when nothing runs that server now. */
export async function retryLocalMcpChatServer(
  op: (name: string, params: Record<string, unknown>) => Promise<unknown>,
  serverKey: string,
): Promise<boolean> {
  try {
    const result = await op(RETRY_OP, { serverKey });
    return !!result && typeof result === "object" && (result as { retried?: unknown }).retried === true;
  } catch (error) {
    if ((error as { message?: unknown } | null)?.message !== `unknown workspace op: ${RETRY_OP}`) throw error;
    await op("mcp.gateway.reconnect", {});
    return true;
  }
}

/** Retry (C5), then Customize when nothing runs that server now: only while
 * the chat that asked is still the one shown, since Customize opens for the
 * whole window. */
export async function retryLocalMcpChatServerOrCustomize(
  op: (name: string, params: Record<string, unknown>) => Promise<unknown>,
  serverKey: string,
  openCustomize: () => void,
  stillHere: () => boolean,
): Promise<void> {
  if (!await retryLocalMcpChatServer(op, serverKey) && stillHere()) openCustomize();
}

/** A wait for sign-in (D36) is over once the agent went on after it. The
 * worker sends nothing when a wait ends (signed in, timed out or stopped), so
 * its note alone is history; a turn that is no longer running (Stop) ends it
 * too. The person's own messages don't: one sent meanwhile waits in the queue. */
function waitOver(messages: readonly AgentMessage[], index: number): boolean {
  return messages.slice(index + 1).some((message) =>
    ((message.kind === "text" && message.role !== "user") || message.kind === "tool" || message.kind === "thinking")
    && !("parentToolId" in message && message.parentToolId));
}

/** What remembers a cloud toast as shown in its chat: a wait for sign-in has
 * its own, so a wait after an earlier failure of that server still shows. */
export function cloudMcpToastMarker(toast: Pick<McpChatToast, "serverKey" | "reason">): string {
  return toast.reason === "sign-in-expired" ? `${toast.serverKey}:wait` : toast.serverKey;
}

/** The shown cloud wait toasts that are no longer current. */
export function retiredCloudMcpWaits(shown: readonly McpChatToast[], current: readonly McpChatToast[]): McpChatToast[] {
  const waiting = new Set(current.filter((toast) => toast.reason === "sign-in-expired").map((toast) => toast.key));
  return shown.filter((toast) => toast.source === "cloud" && toast.reason === "sign-in-expired" && !waiting.has(toast.key));
}

/** A cloud chat's toasts: the worker's note for a failed call of the agent's
 * own (CLOUD_MCP_TOOL_CALL_CODE), one waiting for an expired sign-in
 * (CLOUD_MCP_SIGN_IN_WAIT_CODE, D36) or a call to a server removed in
 * Customize (CLOUD_MCP_REMOVED_CODE), the first per server. A server that
 * failed to connect as the chat started keeps its inline note and no toast. */
export function cloudMcpChatToasts(messages: readonly AgentMessage[], turn: { running?: boolean; /** The new agent chat has no inline note, so those come here too. */ started?: boolean } = {}): McpChatToast[] {
  const toasts = new Map<string, McpChatToast>();
  for (const [index, message] of messages.entries()) {
    if (message.kind !== "error_notice" || (message.code !== CLOUD_MCP_TOOL_CALL_CODE && message.code !== CLOUD_MCP_SIGN_IN_WAIT_CODE
      && message.code !== CLOUD_MCP_REMOVED_CODE && !turn.started)) continue;
    const failure = CloudMcpFailureSchema.safeParse(message.cloud);
    const waits = message.code === CLOUD_MCP_SIGN_IN_WAIT_CODE;
    // A current wait takes the server's place from an earlier failure's toast.
    if (!failure.success || (toasts.has(failure.data.serverId) && !waits)) continue;
    if (waits && (failure.data.reason !== "sign-in-required" || turn.running === false || waitOver(messages, index))) continue;
    if ((failure.data.reason === "removed") !== (message.code === CLOUD_MCP_REMOVED_CODE)) continue;
    const reason: McpChatToastReason = waits ? "sign-in-expired" : failure.data.reason === "removed" ? "removed"
      : failure.data.reason === "sign-in-required" || (turn.started && failure.data.reason === "sign-in-refused") ? "sign-in-needed" : "failed";
    toasts.set(failure.data.serverId, {
      key: `${failure.data.serverId}:${reason}`, serverKey: failure.data.serverId, reason, source: "cloud", cloud: failure.data,
      serverName: mcpServerNameFromNote(failure.data, message.message) ?? "An MCP server",
    });
  }
  return [...toasts.values()];
}

/** What Cursor's own code for a sign-in it waits for is called. Opening the link lets it go on. */
const CURSOR_SIGN_IN = "mcp_sign_in";
/** The sign-ins Cursor waits for right now: one per server, over once it went on or the answer ended. */
export function waitingMcpSignIns(messages: readonly AgentMessage[], turn: { running?: boolean }): McpChatToast[] {
  const toasts = new Map<string, McpChatToast>();
  if (!turn.running) return [];
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    if (message.kind === "text" && message.role === "user" && !message.steeredTurnId) break;
    if (message.kind !== "error_notice" || message.code !== CURSOR_SIGN_IN || waitOver(messages, index)) continue;
    const serverName = /^(.+) needs you to sign in\. Open Tools to authenticate\.$/s.exec(message.message)?.[1]?.trim();
    if (serverName && !toasts.has(serverName)) toasts.set(serverName, { key: `${message.id}:sign-in-needed`, serverKey: mcpGatewayServerKey(serverName), reason: "sign-in-needed", serverName, source: "local", waits: true });
  }
  return [...toasts.values()].reverse();
}

/** D39: Add back restores a removed Zeros server through the control plane,
 * which lets an admin restore any and a member only their own. A member sees
 * no Add back for a server an admin removed. */
export function cloudMcpAddBackAllowed(input: { role: string | null | undefined; removedBy: { you: boolean } | null }): boolean {
  return input.role === "owner" || input.role === "admin" || input.removedBy?.you === true;
}

/** Cloud chats' shown toasts, kept on this device: `<chat>:<server id>`. */
const CLOUD_SHOWN_KEY = "mcp-chat-toasts:cloud-shown";
const MAX_SHOWN = 512;

export function cloudMcpToastShown(chatId: string, serverKey: string): boolean {
  const shown = getSetting<unknown>(CLOUD_SHOWN_KEY, []);
  return Array.isArray(shown) && shown.includes(`${chatId}:${serverKey}`);
}

export function markCloudMcpToastsShown(chatId: string, serverKeys: readonly string[]): void {
  const raw = getSetting<unknown>(CLOUD_SHOWN_KEY, []);
  const shown = Array.isArray(raw) ? raw.filter((value): value is string => typeof value === "string") : [];
  const next = [...shown.filter((value) => !serverKeys.some((key) => value === `${chatId}:${key}`)), ...serverKeys.map((key) => `${chatId}:${key}`)];
  setSetting(CLOUD_SHOWN_KEY, next.slice(-MAX_SHOWN));
}

/** Lets these toasts (by cloudMcpToastMarker) show again in this chat: a
 * retired wait that becomes current again (a Stop that was refused) is shown
 * once more. */
export function forgetCloudMcpToastsShown(chatId: string, serverKeys: readonly string[]): void {
  if (!serverKeys.length) return;
  const raw = getSetting<unknown>(CLOUD_SHOWN_KEY, []);
  const shown = Array.isArray(raw) ? raw.filter((value): value is string => typeof value === "string") : [];
  const forget = new Set(serverKeys.map((key) => `${chatId}:${key}`));
  setSetting(CLOUD_SHOWN_KEY, shown.filter((value) => !forget.has(value)));
}

// The toasts each chat shows now. They stay with their chat while you switch
// chats and go when dismissed or acted on; the engine (Local) or this device
// (cloud) remembers them as shown, so a restart never repeats one.
const visible = new Map<string, readonly McpChatToast[]>();
const listeners = new Set<() => void>();
const EMPTY: readonly McpChatToast[] = [];
const MAX_VISIBLE_CHATS = 64;

function publish(): void {
  for (const listener of listeners) listener();
}

export function subscribeMcpChatToasts(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function mcpChatToastsSnapshot(chatId: string | null | undefined): readonly McpChatToast[] {
  return (chatId && visible.get(chatId)) || EMPTY;
}

/** Add toasts not already showing in the chat. Returns the ones added. */
export function showMcpChatToasts(chatId: string, toasts: readonly McpChatToast[]): McpChatToast[] {
  // A cloud wait for sign-in replaces that server's other toast (D36).
  const waits = (toast: McpChatToast) => toast.source === "cloud" && toast.reason === "sign-in-expired";
  const all = visible.get(chatId) ?? EMPTY;
  const added = toasts.filter((toast) => !all.some((shown) => shown.serverKey === toast.serverKey && (shown.key === toast.key || !waits(toast))));
  if (!added.length) return [];
  const replaced = new Set(added.filter(waits).map((toast) => toast.serverKey));
  const current = all.filter((shown) => !replaced.has(shown.serverKey));
  visible.delete(chatId);
  visible.set(chatId, [...current, ...added]);
  for (const key of [...visible.keys()].slice(0, Math.max(0, visible.size - MAX_VISIBLE_CHATS))) visible.delete(key);
  publish();
  return added;
}

export function dismissMcpChatToast(chatId: string, key: string): void {
  const current = visible.get(chatId);
  if (!current?.some((toast) => toast.key === key)) return;
  const next = current.filter((toast) => toast.key !== key);
  if (next.length) visible.set(chatId, next);
  else visible.delete(chatId);
  publish();
}

/** Tests only. */
export function resetMcpChatToastsForTesting(): void {
  visible.clear();
  publish();
}
