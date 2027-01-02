import { createHash, randomBytes } from "node:crypto";
import type { SessionTools } from "@zeros/protocol/session-tools";

/** The chat (execution) an agent-facing gateway session belongs to. */
export interface McpGatewayCaller {
  agentId: string;
  executionId: string;
  /** The only tools this chat may see and call here. Absent: every tool. */
  tools?: SessionTools;
}

/** `expired`: nobody answered before the wait ended or the turn stopped. */
export type McpToolDecision = "allow_once" | "allow_always" | "deny" | "expired";

export interface McpToolApprovalRequest {
  caller: McpGatewayCaller;
  /** The server's name as the person sees it. */
  server: string;
  tool: string;
  /** The tool's display title, when its server gives one. */
  title?: string;
  /** The server's URL; the card shows only its origin, for the logo. */
  url?: string;
  /** The account the call runs as, by its address or name, where known. */
  account?: string;
  readOnly: boolean;
  arguments: Record<string, unknown>;
  /** Always allow can be saved for this server (This computer servers). */
  canAlwaysAllow: boolean;
  signal: AbortSignal;
}

export type McpToolApprover = (request: McpToolApprovalRequest) => Promise<McpToolDecision>;

/** Each chat reaches a gateway with its own capability, so a tool set to Ask
 * is asked in the chat that called it. One registry serves every gateway the
 * engine opens; capabilities are keyed by the gateway's URL and end with the
 * chat (`revoke`) or the gateway (`forgetGateway`). Lookups go through a
 * SHA-256 of the capability, so a map probe never compares secret bytes. */
export class McpGatewayCallers {
  private readonly byDigest = new Map<string, { url: string; caller: McpGatewayCaller }>();
  private approver: McpToolApprover | null = null;

  setApprover(approver: McpToolApprover | null): void { this.approver = approver; }

  /** Ask for one call. Without an approver nobody can answer, so the call is denied. */
  approve(request: McpToolApprovalRequest): Promise<McpToolDecision> {
    return this.approver ? this.approver(request) : Promise.resolve("deny");
  }

  /** A capability in the gateway's own format (`Bearer` + 43 base64url characters). */
  mint(url: string, caller: McpGatewayCaller): string {
    const authorization = `Bearer ${randomBytes(32).toString("base64url")}`;
    this.byDigest.set(digest(authorization), { url, caller: { ...caller } });
    return authorization;
  }

  callerFor(url: string, authorization: string): McpGatewayCaller | undefined {
    const entry = this.byDigest.get(digest(authorization));
    return entry && entry.url === url ? entry.caller : undefined;
  }

  revoke(executionId: string): void {
    for (const [key, entry] of this.byDigest) if (entry.caller.executionId === executionId) this.byDigest.delete(key);
  }

  forgetGateway(url: string): void {
    for (const [key, entry] of this.byDigest) if (entry.url === url) this.byDigest.delete(key);
  }
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
