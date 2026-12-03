import { readCodexConnections } from "@zeros/protocol/codex-mcp-inventory";
import type { ListMcpServerStatusResponse } from "./generated/v2/ListMcpServerStatusResponse";
import type { McpServerOauthLoginResponse } from "./generated/v2/McpServerOauthLoginResponse";
import type { SessionToolInventoryEntry, SessionToolsSnapshot } from "@zeros/protocol/agent-extensions";
import { normalizeExternalHttpUrl } from "@zeros/protocol/external-url";
import type { CodexAppServerHandle } from "./app-server";
import type { CodexMcpServerSet } from "./mcp-overrides";

export type CodexMcpNames = Pick<CodexMcpServerSet, "labels" | "unavailable">;

/** Codex's MCP rows under each server's own name, then the servers this chat
 * could not give Codex. */
export function withCodexMcpNames<E extends SessionToolsSnapshot["entries"][number] | SessionToolInventoryEntry>(
  entries: readonly E[],
  names: CodexMcpNames,
): E[] {
  const listed = entries.map((entry) => {
    const label = names.labels.get(entry.name);
    return label ? { ...entry, name: label.slice(0, 512) } : entry;
  });
  const unavailable = names.unavailable.map(({ id, name, detail }) => ({ id, name, status: "error", detail }) as E);
  return [...listed, ...unavailable].slice(0, 1000);
}

export function readCodexSessionTools(runtime: Pick<CodexAppServerHandle, "requestTyped">, threadId: string) {
  return readCodexConnections((cursor, timeoutMs) => runtime.requestTyped<"mcpServerStatus/list", ListMcpServerStatusResponse>(
    "mcpServerStatus/list", { threadId, detail: "toolsAndAuthOnly", limit: 100, ...(cursor ? { cursor } : {}) }, { timeoutMs },
  ));
}

export async function authenticateCodexSessionTool(
  runtime: Pick<CodexAppServerHandle, "requestTyped">,
  threadId: string,
  toolId: string,
  beforeLogin?: (name: string) => void,
): Promise<{ authorizationUrl: string; loginId?: string }> {
  // A renderer cannot turn this into login for an arbitrary configured server.
  const current = await readCodexSessionTools(runtime, threadId);
  const registration = current.entries.find(entry => entry.id === toolId && entry.canAuthenticate);
  if (!registration) throw new Error("Authentication is not available for this tool.");
  beforeLogin?.(registration.name);
  const result = await runtime.requestTyped<
    "mcpServer/oauth/login",
    McpServerOauthLoginResponse
  >(
    "mcpServer/oauth/login",
    {
      threadId,
      name: registration.name,
      ...(registration.environmentId ? { environmentId: registration.environmentId } : {}),
    },
    { timeoutMs: 10_000 },
  );
  const authorizationUrl = normalizeExternalHttpUrl(result.authorizationUrl);
  if (!authorizationUrl)
    throw new Error("The provider returned an invalid authentication link.");
  // The adapter keeps this correlation id private; the renderer gets the URL.
  return { authorizationUrl, ...(result.loginId ? { loginId: result.loginId } : {}) };
}
