import type { McpServerRegistration } from "../types";

export interface McpGatewayEndpoint { url: string; authorization: string }
export const MCP_GATEWAY_CAPABILITY_ENV = "ZEROS_MCP_GATEWAY_CAPABILITY";
export const MCP_GATEWAY_SERVER_NAME = "zeros-gateway";
/** A client whose tool loader compiles schema patterns with this regex engine. */
export type McpSchemaDialect = "re2";

/** Pass only the variable reference to provider configuration, never argv. */
export function gatewayRegistration(endpoint: McpGatewayEndpoint, env: Record<string, string>): McpServerRegistration {
  if (!/^Bearer [A-Za-z0-9_-]{43}$/.test(endpoint.authorization)) throw new Error("MCP gateway authorization is unavailable.");
  env[MCP_GATEWAY_CAPABILITY_ENV] = endpoint.authorization;
  return { name: MCP_GATEWAY_SERVER_NAME, transport: "http", url: endpoint.url, headersFromEnv: { Authorization: MCP_GATEWAY_CAPABILITY_ENV } };
}

/** The gateway endpoint serving tool schemas a `dialect` client can load. */
export function gatewaySchemaDialectUrl(url: string, dialect: McpSchemaDialect): string {
  const endpoint = new URL(url);
  endpoint.search = `?schema=${dialect}`;
  return endpoint.toString();
}
