import { randomUUID } from "node:crypto";
import type { RequestPermissionRequest, RequestPermissionResponse } from "@zeros/protocol/agent-events";
import type { McpToolPermissions, RuntimeMcpServer } from "@zeros/protocol/cloud-v2-relay";
import { mcpServerOrigin, mcpToolAskTitle } from "@zeros/protocol/mcp-tool-ask";

export type McpToolMode = "off" | "ask" | "allow";
/** What the gateway asks the chat about before an Ask tool runs. */
export interface McpToolApprovalRequest { serverId: string; server: string; tool: string; readOnly: boolean; arguments: Record<string, unknown>; /** The server's URL; the card shows only its origin, for the logo. */ url?: string;
  /** The person's account on the server, by its address or label (mcp-tool-account-v1), for "· as ada@acme.example". */ account?: string }
export type McpToolDecision = "allow" | "deny" | "expired";
/** The card's answer: Always allow (mcp-always-allow-v1) runs the call like Allow once, and also saves the rule. */
export type McpToolAnswer = McpToolDecision | "allow_always";

const strictness: Record<McpToolMode, number> = { allow: 0, ask: 1, off: 2 };
const stricter = (a: McpToolMode, b: McpToolMode) => strictness[a] >= strictness[b] ? a : b;

/** A tool's mode: its own rule, then its group's default (Read-only when the
 * server marks it `readOnlyHint`, otherwise Can make changes), then Allow.
 * `tool_permissions` is the whole answer when present: the control plane also
 * lists its Off and Ask tools in `disabled_tools` only for workers that cannot
 * read it. A tool the session has not listed (`readOnly` undefined) takes the
 * stricter default, so a server cannot loosen a rule by skipping its list.
 * `member_tool_permissions` (U9), the person's own rules, are read the same
 * way, and the stricter of the two modes wins. */
export function mcpToolMode(config: RuntimeMcpServer, tool: string, readOnly: boolean | undefined): McpToolMode {
  const permissions: McpToolPermissions | undefined = config.tool_permissions;
  const admin = permissions ? modeIn(permissions, tool, readOnly)
    : config.transport !== "stdio" && config.disabled_tools?.includes(tool) ? "off" : "allow";
  // U9: the person's own rules for an organization server only make it stricter.
  return config.member_tool_permissions ? stricter(admin, modeIn(config.member_tool_permissions, tool, readOnly)) : admin;
}

function modeIn(permissions: McpToolPermissions, tool: string, readOnly: boolean | undefined): McpToolMode {
  if (permissions.tools && Object.hasOwn(permissions.tools, tool)) return permissions.tools[tool]!;
  const read = permissions.defaults?.read_only ?? "allow", changes = permissions.defaults?.changes ?? "allow";
  return readOnly === undefined ? stricter(read, changes) : readOnly ? read : changes;
}

/** The chat card for one Ask call, shaped like Local's (gateway/tool-approvals):
 * saved chat policies never answer it, and full access does not either
 * (AgentInteractions.allowPending), so a tool set to Ask asks every time.
 * `alwaysAllow`: the turn's person may change this server's rules (the lease's
 * `mcpEditable`), so the card offers Always allow too. */
export function mcpToolPermissionRequest(request: McpToolApprovalRequest, executionId: string, options: { alwaysAllow?: boolean } = {}): RequestPermissionRequest {
  const origin = mcpServerOrigin(request.url);
  // "· as ada@acme.example" (Cust-MCP-Chat #1), bounded as Local's card is.
  const account = request.account?.trim().slice(0, 128).trim() || undefined;
  return {
    sessionId: executionId, executionId,
    toolCall: { toolCallId: `mcp-ask:${randomUUID()}`, title: request.tool, kind: "other", status: "pending", rawInput: request.arguments },
    options: [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" },
      ...(options.alwaysAllow ? [{ optionId: "allow_always", name: "Always allow", kind: "allow_always" as const }] : []),
      { optionId: "deny", name: "Deny", kind: "reject_once" }],
    title: mcpToolAskTitle(request.server, request.tool),
    contextItems: [request.tool, request.readOnly ? "Read-only" : "Can make changes"],
    useOptionNames: true, allowLocalPolicies: false,
    mcpTool: { server: request.server, tool: request.tool, readOnly: request.readOnly, ...(origin ? { origin } : {}), ...(account ? { account } : {}) },
  };
}

/** Always allow counts only where the card offered it; any other choice denies. */
export function mcpToolDecision(response: RequestPermissionResponse, options: { alwaysAllow?: boolean } = {}): McpToolAnswer {
  if (response.outcome.outcome !== "selected") return "expired";
  if (response.outcome.optionId === "allow_always" && options.alwaysAllow) return "allow_always";
  return response.outcome.optionId === "allow_once" ? "allow" : "deny";
}
