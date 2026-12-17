import type { QuestionRequest } from "@zeros/protocol/agent-events";
import type { RuntimeMcpServer } from "@zeros/protocol/cloud-v2-relay";
import { mcpServerHost } from "@zeros/protocol/mcp-elicitation";

/** An MCP form asked mid-turn names its server by the key the agent knows it
 * by. Show the server's own name and its site from the delivered configuration
 * (Cust-MCP-Chat #4), never from the request. Anything else passes unchanged. */
export function withMcpFormSource(
  request: QuestionRequest,
  servers: ReadonlyMap<string, { id: string; name: string }> | undefined,
  configs: readonly RuntimeMcpServer[],
): QuestionRequest {
  const key = request.mcpForm?.server;
  const server = key ? servers?.get(key) : undefined;
  if (!request.mcpForm || !server) return request;
  const config = configs.find((entry) => entry.id === server.id);
  const host = config && config.transport !== "stdio" ? mcpServerHost(config.url) : undefined;
  return { ...request, mcpForm: { ...request.mcpForm, server: server.name, ...(host ? { host } : {}) } };
}
