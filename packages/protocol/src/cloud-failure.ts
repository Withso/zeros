import { z } from "zod";

import { AGENT_PROVIDERS, CloudAgentProviderSchema } from "./agent-providers";

export const CloudProviderFailureSchema = z.object({
  source: z.literal("provider"),
  provider: CloudAgentProviderSchema,
  reason: z.enum(["auth-required", "verification-required", "credentials-unavailable", "rate-limited", "session-expired", "model-unavailable", "provider-unavailable",
    /** Creator pays: an organization cloud workspace with no (eligible) Creator runs no turns until an admin reassigns it. */
    "creator-required"]),
  retryAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  /** Creator pays: whose agent login is missing. Absent from an older control plane (then the sender's, as before). */
  loginRequiredFrom: z.enum(["self", "creator"]).optional(),
}).strict();
export const CloudMcpFailureSchema = z.object({
  source: z.literal("mcp"),
  serverId: z.uuid(),
  reason: z.enum(["sign-in-required", "sign-in-refused", "server-error", "unreachable",
    /** The agent called a server removed in Customize (D39). Sent only with CLOUD_MCP_REMOVED_CODE. */
    "removed"]),
}).strict();
export const CloudFailureSchema = z.discriminatedUnion("source", [CloudProviderFailureSchema, CloudMcpFailureSchema]);
export type CloudProviderFailure = z.infer<typeof CloudProviderFailureSchema>;
export type CloudMcpFailure = z.infer<typeof CloudMcpFailureSchema>;
/** An MCP note's `code` when the agent's own call to that server failed. Only
 * these become a chat's toast (B17); a server that failed to connect when the
 * chat started stays an inline note. Older apps ignore the code. */
export const CLOUD_MCP_TOOL_CALL_CODE = "mcp-tool-call";
/** An MCP note's `code` when the agent's call found the server's sign-in
 * expired and waits for the person to sign in again (D36). Older apps show it
 * as an inline note. */
export const CLOUD_MCP_SIGN_IN_WAIT_CODE = "mcp-sign-in-wait";
/** An MCP note's `code` when the agent called a server removed in Customize
 * (D39): the chat's Add back toast. Older apps show it as an inline note. */
export const CLOUD_MCP_REMOVED_CODE = "mcp-removed";
export type CloudFailure = z.infer<typeof CloudFailureSchema>;

/** A configured MCP server name as one short line, or null when unusable. */
export function mcpServerLabel(name: string | null | undefined): string | null {
  const line = (name ?? "").replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim();
  return line ? (line.length > 80 ? `${line.slice(0, 79)}…` : line) : null;
}

/** The server name an MCP note was written with (cloudFailureMessage), or null
 * for the unnamed copy or any other text. */
export function mcpServerNameFromNote(failure: CloudMcpFailure, message: string): string | null {
  const [before, after] = cloudFailureMessage(failure, "{server}").split("{server}");
  if (before === undefined || after === undefined || !message.startsWith(before) || !message.endsWith(after)) return null;
  return mcpServerLabel(message.slice(before.length, message.length - after.length));
}

/** Public copy is derived from bounded evidence, never from upstream prose.
 * An MCP failure may name its server by the name configured in Zeros. */
export function cloudFailureMessage(failure: CloudFailure, mcpServerName?: string | null): string {
  const server = failure.source === "mcp" ? mcpServerLabel(mcpServerName) : null;
  if (server) switch (failure.reason) {
    case "sign-in-required": return `${server} needs sign-in. Connect the server to continue.`;
    case "sign-in-refused": return `Access to ${server} was refused. Check the server connection and account permissions.`;
    case "server-error": return `${server} could not complete the request. Retry the server connection.`;
    case "unreachable": return `The connection to ${server} is unavailable. Retry when it is reachable.`;
    case "removed": return `${server} was removed in Customize, so the agent can’t use it here.`;
  }
  switch (failure.reason) {
    case "auth-required": return "The provider rejected its credentials. Reconnect the provider account, then try again.";
    case "verification-required": return "The provider requires account verification. Check the provider account before trying again.";
    case "credentials-unavailable": return "The cloud provider connection is unavailable. Zeros is waiting for renewed credentials.";
    case "rate-limited": return "The provider's usage or rate limit was reached. Try again later.";
    case "session-expired": return "The provider session is no longer available. Start a new session to continue.";
    case "model-unavailable": return "This model is unavailable for the provider account. Choose another model.";
    case "provider-unavailable": return `${AGENT_PROVIDERS[failure.provider].name} could not be reached or is temporarily unavailable. Try again later.`;
    case "creator-required": return "This workspace has no Creator. An admin can reassign it.";
    case "sign-in-required": return "This MCP server requires sign-in. Connect the server to continue.";
    case "sign-in-refused": return "Access to this MCP server was refused. Check the server connection and account permissions.";
    case "server-error": return "The MCP server could not complete the request. Retry the server connection.";
    case "unreachable": return "The MCP server connection is unavailable. Retry when it is reachable.";
    case "removed": return "This MCP server was removed in Customize, so the agent can’t use it here.";
  }
}
