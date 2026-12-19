// A chat's MCP notices (B17): the engine records one when the agent's call to
// a server fails in that chat, at most once per server per chat, and the
// renderer shows it as a toast above the composer. Opening a chat or a server
// that is merely signed out records nothing: only a failed call does.

import { mcpScriptCallFailures, mcpToolErrorText, mcpToolIdentity, type McpNoticeNames, type McpToolLike } from "../../../shared/mcp-tool-identity";
import { z } from "zod";
import { ackMcpChatNotices, listMcpServers, listPendingMcpChatNotices, recordMcpChatNotice, type McpChatNotice, type McpChatNoticeReason } from "../db/mcp-servers";
import { openZerosDb } from "../db";
import { sanitizeServerName } from "./gateway/aggregate";
import { MCP_RESTORE_WINDOW_MS } from "../settings/mcp-local-saves";

export interface McpChatNoticePayload {
  /** The server's name as the chat saw it. */
  serverName: string;
  /** A removed This computer server Undo can still bring back (`mcp.restoreServer`). */
  restoreId?: string;
  /** Its repository's folder, for a repository-only server. */
  repoRoot?: string;
  /** The Zeros server a chat runs under a generated name (D21, D49), for its
   * toast's Sign in and Add back. */
  serverId?: string;
}

type FailureKind = "account-changed" | "sign-in" | "key-rejected" | "missing-tool" | "failed";

/** The server left with the account or organization (D91): the organization
 * runtime's sign-in refuses it and the gateway answers a call to it so. */
const ACCOUNT_CHANGED = /account or (?:workspace|organization) changed/i;
/** Copy the gateway (gateway/server.ts) and MCP clients use when a server's
 * sign-in is gone. */
const SIGN_IN = /needs sign-in|needs authentication|\b401\b|unauthori[sz]ed|authorization (?:expired|was revoked)|mcp_auth_required|invalid_token/i;
/** A header server refused its API key (gateway/server.ts): editing the key
 * fixes it, not a sign-in (B8). */
const KEY_REJECTED = /API key was rejected/i;
/** The gateway no longer serves the tool, or the provider no longer has it. */
const MISSING_TOOL = /unknown tool|no such tool/i;
/** The server, not the tool's own answer, failed: a closed or refused
 * connection, a timeout or a 5xx. A tool that ran and returned an error (an
 * issue not found, bad arguments) is the agent's business, not a notice. */
const SERVER_FAILED = /MCP error -3200[01]\b|connection closed|not connected|lost its connection|ECONNREFUSED|ECONNRESET|fetch failed|timed? ?out|HTTP 5\d\d|could not start|server (?:is )?unavailable|is unavailable right now|could not reach this MCP server/i;

export function classifyMcpToolFailure(text: string): FailureKind | null {
  if (ACCOUNT_CHANGED.test(text)) return "account-changed";
  if (KEY_REJECTED.test(text)) return "key-rejected";
  if (SIGN_IN.test(text)) return "sign-in";
  if (MISSING_TOOL.test(text)) return "missing-tool";
  if (SERVER_FAILED.test(text)) return "failed";
  return null;
}

function deletedAtMs(value: string): number {
  return Date.parse(`${value.replace(" ", "T")}Z`);
}

/** A This computer server removed within the Undo window whose name the
 * chat's tools carry, when no live server has that name. */
export function removedLocalMcpServer(serverKey: string, now = Date.now()): { id: string; name: string; repoRoot?: string } | null {
  const named = listMcpServers({ includeDeleted: true }).filter((row) => sanitizeServerName(row.name) === serverKey);
  if (named.some((row) => row.deletedAt === null)) return null;
  const removed = named
    .filter((row) => row.deletedAt !== null && now - deletedAtMs(row.deletedAt) <= MCP_RESTORE_WINDOW_MS)
    .sort((a, b) => deletedAtMs(b.deletedAt!) - deletedAtMs(a.deletedAt!))[0];
  if (!removed) return null;
  const repoRoot = removed.repoId
    ? (openZerosDb().prepare("SELECT root_path FROM repos WHERE id = ?").get(removed.repoId) as { root_path: string | null } | undefined)?.root_path ?? undefined
    : undefined;
  return { id: removed.id, name: removed.name, ...(repoRoot ? { repoRoot } : {}) };
}

function hasLiveLocalServer(serverKey: string): boolean {
  return listMcpServers().some((row) => sanitizeServerName(row.name) === serverKey);
}

/** Record the notice a failed MCP call earns in `chatId`. True only for the
 * first new notice of a server in that chat. `names`: how the chat names its
 * servers (B9). */
export function noteMcpToolFailure(chatId: string, tool: McpToolLike & { status?: string }, names?: McpNoticeNames): boolean {
  if (tool.status !== "failed" && tool.status !== "completed") return false;
  const identity = tool.status === "failed" ? mcpToolIdentity(tool) : null;
  if (identity) return noteMcpCallFailure(chatId, identity.server, mcpToolErrorText(tool), names);
  // A script tool (OpenCode's execute) may report MCP calls that failed
  // inside it, even when the script itself completed.
  let noted = false;
  for (const failure of mcpScriptCallFailures(tool)) noted = noteMcpCallFailure(chatId, failure.server, failure.error, names) || noted;
  return noted;
}

function noteMcpCallFailure(chatId: string, server: string, errorText: string, names?: McpNoticeNames): boolean {
  const kind = classifyMcpToolFailure(errorText.slice(0, 8192));
  if (!kind) return false;
  const serverKey = sanitizeServerName(server);
  const name = names?.(serverKey);
  // A This computer server renamed beside a Zeros one is saved under its own name.
  const localKey = name?.localName ? sanitizeServerName(name.localName) : serverKey;
  let reason: McpChatNoticeReason;
  let payload: McpChatNoticePayload = { serverName: (name?.label ?? server).slice(0, 128), ...(name?.serverId ? { serverId: name.serverId } : {}) };
  if (kind === "account-changed") reason = "account-changed";
  else if (kind === "sign-in") reason = "sign-in-needed";
  else if (kind === "key-rejected") reason = "key-rejected";
  else {
    const removed = removedLocalMcpServer(localKey);
    if (removed) {
      reason = "removed";
      payload = { serverName: removed.name, restoreId: removed.id, ...(removed.repoRoot ? { repoRoot: removed.repoRoot } : {}) };
    } else if (kind === "missing-tool") {
      // The gateway names a server it still fronts; only one it no longer has,
      // and that isn't a This computer server, was removed (a Zeros server).
      if (!/unknown tool: /i.test(errorText) || hasLiveLocalServer(localKey)) return false;
      reason = "removed";
    } else reason = "failed";
  }
  try {
    return recordMcpChatNotice({ chatId, serverKey, reason, payload });
  } catch {
    // A notice never disturbs the chat.
    return false;
  }
}

const chatId = z.string().min(1).max(256);
const noticeKey = z.object({
  serverKey: z.string().min(1).max(512),
  reason: z.enum(["sign-in-expired", "sign-in-needed", "key-rejected", "failed", "removed", "account-changed"]),
}).strict();
export const mcpChatNoticesListSchema = z.object({ chatId }).strict();
export const mcpChatNoticesAckSchema = z.object({ chatId, keys: z.array(noticeKey).min(1).max(64) }).strict();

/** `mcp.chatNotices.list`: the chat's notices not yet shown. */
export function listMcpChatNotices(params: unknown): McpChatNotice[] {
  return listPendingMcpChatNotices(mcpChatNoticesListSchema.parse(params).chatId);
}

/** `mcp.chatNotices.ack`: shown, so never again in this chat. */
export function ackMcpChatNoticesOp(params: unknown): { acked: number } {
  const input = mcpChatNoticesAckSchema.parse(params);
  return { acked: ackMcpChatNotices(input.chatId, input.keys) };
}

/** A live gateway as Retry sees it. */
export interface McpRetryGateway { readonly backends: readonly { name: string }[]; reconnect(): Promise<void> }
export const mcpChatNoticesRetrySchema = z.object({ serverKey: noticeKey.shape.serverKey }).strict();

/** `mcp.chatNotices.retry` (C5): a Local chat's Retry reconnects the server
 * whatever its placement: every gateway that fronts it, This computer's,
 * a project's, or a workspace's organization and Myself servers. False when
 * no gateway fronts it now. */
export async function retryMcpChatServer(gateways: readonly McpRetryGateway[], serverKey: string): Promise<boolean> {
  const fronting = gateways.filter((gateway) => gateway.backends.some((backend) => sanitizeServerName(backend.name) === serverKey));
  await Promise.all(fronting.map((gateway) => gateway.reconnect()));
  return fronting.length > 0;
}
