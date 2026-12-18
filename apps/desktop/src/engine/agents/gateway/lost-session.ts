import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SseError } from "@modelcontextprotocol/sdk/client/sse.js";
import { McpError } from "@modelcontextprotocol/sdk/types.js";

/** An MCP server over HTTP no longer knows Zeros' session to it, so it never
 * ran the request: it restarted (a 404 for the session, or the SDK's "Server
 * not initialized"), or nothing listens yet (refused). Opening a new session
 * and sending the request again can't run a call twice. A reset is not one of
 * these: the server may have read the request first. */
export function isLostMcpSession(error: unknown): boolean {
  const code = error instanceof StreamableHTTPError || error instanceof SseError || error instanceof McpError ? error.code : undefined;
  const message = error instanceof Error ? error.message : "";
  if (code === 404 || /^Error POSTing to endpoint \(HTTP 404\):/.test(message)) return true;
  if ((code === 400 || /\(HTTP 400\)/.test(message)) && /Server not initialized|Session not found|No valid session/i.test(message)) return true;
  const cause = error instanceof Error && error.cause instanceof Error ? error.cause : undefined;
  return /ECONNREFUSED/.test(`${message} ${cause?.message ?? ""} ${(cause as { code?: string } | undefined)?.code ?? ""}`);
}
