import { randomUUID } from "node:crypto";
import type { RequestPermissionRequest, RequestPermissionResponse } from "@zeros/protocol/agent-events";
import { mcpServerOrigin, mcpToolAskTitle } from "@zeros/protocol/mcp-tool-ask";
import type { AgentGatewayEvents } from "../types";
import { PERMISSION_RESPONSE_TIMEOUT_MS } from "../adapters/shared/constants";
import type { McpToolApprovalRequest, McpToolDecision } from "./callers";

const ALLOW_ONCE = "allow_once";
const ALLOW_ALWAYS = "allow_always";
const DENY = "deny";

/** The chat card for one Ask call: the same PermissionCard agents use, in
 * the composer's place. Saved chat policies never answer it
 * (`allowLocalPolicies: false`), so a rule set to Ask asks every time. */
export function mcpToolApprovalRequest(request: McpToolApprovalRequest, permissionId: string): RequestPermissionRequest {
  const tool = request.title ?? request.tool;
  const origin = mcpServerOrigin(request.url);
  // "· as ada@acme.example" (Cust-MCP-Chat #1): the account's address or name, bounded.
  const account = request.account?.trim().slice(0, 128) || undefined;
  return {
    sessionId: request.caller.executionId,
    executionId: request.caller.executionId,
    toolCall: {
      toolCallId: `mcp-ask:${permissionId}`,
      title: tool,
      kind: "other",
      status: "pending",
      rawInput: request.arguments,
    },
    options: [
      { optionId: ALLOW_ONCE, name: "Allow once", kind: "allow_once" },
      ...(request.canAlwaysAllow ? [{ optionId: ALLOW_ALWAYS, name: "Always allow", kind: "allow_always" as const }] : []),
      { optionId: DENY, name: "Deny", kind: "reject_once" },
    ],
    title: mcpToolAskTitle(request.server, tool),
    // Older apps show these pills; this one words them in the card's meta line.
    contextItems: [tool, request.readOnly ? "Read-only" : "Can make changes"],
    useOptionNames: true,
    allowLocalPolicies: false,
    mcpTool: { server: request.server, tool, readOnly: request.readOnly, ...(origin ? { origin } : {}), ...(account ? { account } : {}) },
  };
}

interface Pending {
  agentId: string;
  executionId: string;
  settle: (decision: McpToolDecision) => void;
}

/** Tool calls waiting for the person. Each wait ends with an answer, the
 * call's own cancellation, Stop, the chat closing, or the timeout every
 * agent permission uses; only an answer lets the call run. */
export class McpToolApprovals {
  private readonly pending = new Map<string, Pending>();
  constructor(
    private readonly events: Pick<AgentGatewayEvents, "onPermissionRequest" | "onPermissionSettled">,
    private readonly timeoutMs = PERMISSION_RESPONSE_TIMEOUT_MS,
  ) {}

  request(request: McpToolApprovalRequest): Promise<McpToolDecision> {
    if (request.signal.aborted) return Promise.resolve("expired");
    const permissionId = randomUUID();
    const { agentId, executionId } = request.caller;
    return new Promise<McpToolDecision>((resolve) => {
      const onAbort = () => settle("expired");
      const timer = setTimeout(() => settle("expired"), this.timeoutMs);
      const settle = (decision: McpToolDecision) => {
        if (!this.pending.delete(permissionId)) return;
        clearTimeout(timer);
        request.signal.removeEventListener("abort", onAbort);
        this.events.onPermissionSettled?.(agentId, permissionId, executionId);
        resolve(decision);
      };
      this.pending.set(permissionId, { agentId, executionId, settle });
      request.signal.addEventListener("abort", onAbort, { once: true });
      this.events.onPermissionRequest(agentId, permissionId, mcpToolApprovalRequest(request, permissionId));
    });
  }

  /** True when this permission was one of ours. */
  respond(permissionId: string, response: RequestPermissionResponse): boolean {
    const pending = this.pending.get(permissionId);
    if (!pending) return false;
    const outcome = response.outcome;
    const decision: McpToolDecision = outcome.outcome !== "selected" ? "expired"
      : outcome.optionId === ALLOW_ONCE ? "allow_once"
        : outcome.optionId === ALLOW_ALWAYS ? "allow_always"
          : "deny";
    pending.settle(decision);
    return true;
  }

  /** Stop or the chat closing: nothing waiting in that chat runs. */
  cancelExecution(executionId: string): void {
    for (const pending of [...this.pending.values()]) if (pending.executionId === executionId) pending.settle("expired");
  }

  pendingCount(): number { return this.pending.size; }
}
