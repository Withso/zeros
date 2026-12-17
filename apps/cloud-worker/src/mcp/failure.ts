import { randomUUID } from "node:crypto";
import type { SessionNotification } from "@zeros/protocol/agent-events";
import { CLOUD_MCP_REMOVED_CODE, CLOUD_MCP_SIGN_IN_WAIT_CODE, CLOUD_MCP_TOOL_CALL_CODE, CloudMcpFailureSchema, cloudFailureMessage, type CloudMcpFailure } from "@zeros/protocol/cloud-v2-relay";
import type { McpFailureDuring } from "./gateway";

export function mcpFailure(serverId: string, error: unknown): CloudMcpFailure {
  const value = error && typeof error === "object" ? error as Record<string, unknown> : {};
  const known = CloudMcpFailureSchema.safeParse(value.cloud);
  if (known.success && known.data.serverId === serverId) return known.data;
  const status = value.status ?? value.statusCode;
  const reason = value.code === "mcp_auth_required" || status === 401 ? "sign-in-required"
    : status === 403 ? "sign-in-refused"
    : typeof status === "number" || typeof value.code === "number" ? "server-error" : "unreachable";
  return { source: "mcp", serverId, reason };
}

export function mcpFailureError(cloud: CloudMcpFailure): Error & { cloud: CloudMcpFailure } {
  return Object.assign(new Error(cloudFailureMessage(cloud)), { cloud });
}

/** The chat's note for a failed MCP server, and its once-per-chat key. A failed
 * call of the agent's own, or one waiting for sign-in (D36), is coded so the app
 * shows it as the chat's toast. */
export function mcpFailureNotice(sessionId: string, cloud: CloudMcpFailure, serverName: string | undefined, during: McpFailureDuring | undefined,
  at = Date.now()): { key: string; notification: SessionNotification } {
  return {
    key: `${cloud.serverId}:${cloud.reason}${during ? `:${during}` : ""}`,
    notification: { sessionId, update: { sessionUpdate: "error_notice", noticeId: `mcp:${randomUUID()}`, severity: "warning", recoverable: true,
      message: cloudFailureMessage(cloud, serverName), cloud,
      ...(cloud.reason === "removed" ? { code: CLOUD_MCP_REMOVED_CODE }
        : during ? { code: during === "tool-call" ? CLOUD_MCP_TOOL_CALL_CODE : CLOUD_MCP_SIGN_IN_WAIT_CODE } : {}), at } },
  };
}
