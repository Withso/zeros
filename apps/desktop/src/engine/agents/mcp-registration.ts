import type { McpServerRegistration } from "./types";
import { hasLocalDevelopmentEnvironment, withoutLocalDevelopment } from "../env/local-development";

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,255}$/;

/** A failure that belongs to one MCP server. The chat starts without that
 * server, and this message is shown beside it in the chat's tools. */
export class McpServerStartError extends Error {}

export interface UnavailableMcpServer {
  name: string;
  detail: string;
}

export const INVALID_SAVED_VARIABLE_NAME = "This server has an invalid saved variable name. Edit the server to fix it.";

/** Other failures can carry paths or process output, so they get a fixed
 * message instead. */
export function unavailableMcpServer(name: string, error: unknown): UnavailableMcpServer {
  return {
    name,
    detail: error instanceof McpServerStartError
      ? error.message
      : "Could not start this server. Check its settings, then start a new chat.",
  };
}

/** Materialize an HTTP MCP registration for SDKs that do not support
 * environment-backed headers themselves. The secret stays out of the durable
 * registration and provider argv; it exists only in the already-authorized
 * session environment and the SDK request configuration. */
export function materializeMcpServerRegistration(
  registration: McpServerRegistration,
  env: Readonly<Record<string, string | undefined>>,
): McpServerRegistration {
  if (registration.transport === "stdio" && registration.envFromEnv) {
    const values = { ...(registration.env ?? {}) };
    for (const [name, reference] of Object.entries(registration.envFromEnv)) {
      if (!ENV_NAME.test(name) || !ENV_NAME.test(reference)) throw new McpServerStartError(INVALID_SAVED_VARIABLE_NAME);
      if (env[reference] === undefined) throw new McpServerStartError("This server is missing a saved variable. Edit the server to enter it again.");
      values[name] = env[reference]!;
    }
    const { envFromEnv: _references, ...rest } = registration;
    return { ...rest, env: withoutLocalDevelopment(values) };
  }
  if (registration.transport === "stdio" && registration.env && hasLocalDevelopmentEnvironment(registration.env)) {
    return { ...registration, env: withoutLocalDevelopment(registration.env) };
  }
  if (
    registration.transport === "stdio" ||
    !registration.headersFromEnv ||
    Object.keys(registration.headersFromEnv).length === 0
  ) {
    return registration;
  }

  const headers = { ...(registration.headers ?? {}) };
  const occupied = new Set(Object.keys(headers).map((name) => name.toLowerCase()));
  for (const [header, envName] of Object.entries(
    registration.headersFromEnv,
  )) {
    if (!HEADER_NAME.test(header) || !ENV_NAME.test(envName)) {
      throw new Error("An MCP server has an invalid credential reference.");
    }
    if (occupied.has(header.toLowerCase())) {
      throw new Error("An MCP server defines the same HTTP header twice.");
    }
    const value = env[envName];
    if (!value) {
      throw new Error("An MCP server is missing its required session credential.");
    }
    headers[header] = value;
    occupied.add(header.toLowerCase());
  }

  return {
    name: registration.name,
    transport: registration.transport,
    url: registration.url,
    headers,
    // Non-secret per-server policy survives materialization (a Local CLI wait
    // needs its longer deadline in the SDK config too).
    ...(registration.toolTimeoutSec !== undefined ? { toolTimeoutSec: registration.toolTimeoutSec } : {}),
    ...(registration.defaultToolsApproval !== undefined ? { defaultToolsApproval: registration.defaultToolsApproval } : {}),
  };
}

export function materializeMcpServerRegistrations(
  registrations: readonly McpServerRegistration[],
  env: Readonly<Record<string, string | undefined>>,
): McpServerRegistration[] {
  return registrations.map((registration) =>
    materializeMcpServerRegistration(registration, env),
  );
}

/** The configured address of the server an MCP request came from, found by the
 * name the provider reports (its own, or the name Codex gives it). A gateway
 * route answers with its own server's address, never the loopback route; a
 * command server has none. Used only to show the server's site in the chat. */
export function configuredMcpServerUrl(
  registrations: readonly McpServerRegistration[] | undefined,
  serverName: string | undefined,
): string | undefined {
  if (!registrations || !serverName) return undefined;
  const server =
    registrations.find((entry) => entry.name === serverName) ??
    registrations.find((entry) => entry.name.replace(/[^A-Za-z0-9_-]/g, "_") === serverName);
  const own = server && server.transport !== "stdio" && server.zerosRoute ? server.direct : server;
  if (!own || own.transport === "stdio") return undefined;
  return own.zerosRoute ? undefined : own.url;
}
