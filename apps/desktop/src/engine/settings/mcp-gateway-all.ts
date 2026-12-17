import { channel } from "../runtime";
import { readLocalFlag } from "./mcp-local-store";

/** Task 9: every Local MCP server reaches agents through a Zeros gateway route
 * (per server, same name), so Off rules, redaction and the Antigravity schema
 * view apply to all of them. On in dev builds only until the per-agent Mac
 * measurements pass; a local settings row with value "0" turns it off there to
 * compare. Alpha and stable keep today's direct registrations. */
export const MCP_GATEWAY_ALL_FLAG = "mcp_gateway_all";

const MCP_GATEWAY_ALL_CHANNELS: readonly string[] = ["dev"];

/** The channel is checked first so other channels never open zeros.db here. */
export function mcpGatewayAllEnabled(): boolean {
  try {
    return MCP_GATEWAY_ALL_CHANNELS.includes(channel()) && readLocalFlag(MCP_GATEWAY_ALL_FLAG) !== "0";
  } catch {
    return false;
  }
}
