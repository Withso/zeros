import { randomUUID } from "node:crypto";
import type { RequestPermissionRequest, RequestPermissionResponse } from "@zeros/protocol/agent-events";
import { mcpServerOrigin, mcpToolAskTitle } from "@zeros/protocol/mcp-tool-ask";
import { GO_ON, GO_ON_NOT, type HandoverQuestion } from "../../../../shared/agent-handover";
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

/** Work for another computer, in full, for the person alone: once, never by a saved rule, and never by an agent. */
export function handoverAskRequest(executionId: string, { title, text, details, always }: HandoverQuestion, permissionId: string): RequestPermissionRequest {
  return {
    sessionId: executionId, executionId,
    toolCall: { toolCallId: `handover-ask:${permissionId}`, title, kind: "other", status: "pending" },
    options: [{ optionId: ALLOW_ONCE, name: "Allow once", kind: "allow_once" }, ...(always ? [{ optionId: ALLOW_ALWAYS, name: always, kind: "allow_always" as const }] : []),
      { optionId: DENY, name: "Deny", kind: "reject_once" }],
    ...(always && { offersAlways: true }), title, text, contextItems: details, allowLocalPolicies: false, requiresExplicitApproval: true, approveOnce: true,
  };
}

/** Whether agents may go on without the person, asked in the chat where they last wrote. The same lock as for work elsewhere. */
export function goOnAskRequest(executionId: string, title: string, permissionId: string): RequestPermissionRequest {
  return {
    sessionId: executionId, executionId,
    toolCall: { toolCallId: `go-on-ask:${permissionId}`, title, kind: "other", status: "pending" },
    options: [{ optionId: ALLOW_ONCE, name: GO_ON, kind: "allow_once" }, { optionId: DENY, name: GO_ON_NOT, kind: "reject_once" }],
    title, allowLocalPolicies: false, requiresExplicitApproval: true, approveOnce: true, ownAnswers: true,
  };
}

interface Pending {
  agentId: string;
  executionId: string;
  settle: (decision: McpToolDecision) => void;
}

/** Tool calls waiting for the person. Each wait ends with an answer, the
 * call's own cancellation, Stop, or the chat closing. Only an answer lets the call run. */
export class McpToolApprovals {
  private readonly pending = new Map<string, Pending>();
  private readonly watchers = new Set<(executionId: string) => void>();

  /** The provider can't see an approval the gateway asks for on its behalf. */
  watch(executionId: string, listener: (waiting: boolean) => void): () => void {
    const changed = (id: string) => {
      if (id === executionId) listener([...this.pending.values()].some(entry => entry.executionId === id));
    };
    this.watchers.add(changed);
    changed(executionId);
    return () => this.watchers.delete(changed);
  }

  constructor(
    private readonly events: Pick<AgentGatewayEvents, "onPermissionRequest" | "onPermissionSettled">,
    private readonly timeoutMs = PERMISSION_RESPONSE_TIMEOUT_MS,
  ) {}

  request(request: McpToolApprovalRequest): Promise<McpToolDecision> {
    return this.open(request.caller, request.signal, permissionId => mcpToolApprovalRequest(request, permissionId), null);
  }

  async confirm(caller: { agentId: string; executionId: string }, question: HandoverQuestion, signal: AbortSignal): Promise<"once" | "always" | null> {
    const answer = await this.open(caller, signal, permissionId => handoverAskRequest(caller.executionId, question, permissionId));
    return answer === "allow_once" ? "once" : answer === "allow_always" && question.always ? "always" : null;
  }

  /** Null: it went without an answer. No agent waits for it and it comes up while the person is away, so it has no deadline. */
  async goOn(caller: { agentId: string; executionId: string }, title: string, signal: AbortSignal): Promise<boolean | null> {
    const answer = await this.open(caller, signal, permissionId => goOnAskRequest(caller.executionId, title, permissionId), null);
    return answer === "expired" ? null : answer === "allow_once";
  }

  private open({ agentId, executionId }: { agentId: string; executionId: string }, signal: AbortSignal, card: (permissionId: string) => RequestPermissionRequest,
    timeoutMs: number | null = this.timeoutMs): Promise<McpToolDecision> {
    if (signal.aborted) return Promise.resolve("expired");
    const permissionId = randomUUID();
    return new Promise<McpToolDecision>((resolve) => {
      const onAbort = () => settle("expired");
      const timer = timeoutMs === null ? undefined : setTimeout(() => settle("expired"), timeoutMs);
      const settle = (decision: McpToolDecision) => {
        if (!this.pending.delete(permissionId)) return;
        for (const changed of this.watchers) changed(executionId);
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        this.events.onPermissionSettled?.(agentId, permissionId, executionId);
        resolve(decision);
      };
      this.pending.set(permissionId, { agentId, executionId, settle });
      for (const changed of this.watchers) changed(executionId);
      signal.addEventListener("abort", onAbort, { once: true });
      this.events.onPermissionRequest(agentId, permissionId, card(permissionId));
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
