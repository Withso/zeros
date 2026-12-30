import { randomUUID } from "node:crypto";
import type { SessionNotification } from "@zeros/protocol/agent-events";

export function unsupportedInputNotice(sessionId: string, kind: "question" | "elicitation" | "url"): SessionNotification {
  const message = kind === "question"
    ? "The agent asked a question. The request was cancelled because cloud workspaces cannot answer it yet. Continue in a Local workspace."
    : kind === "url" ? "Cloud workspaces can’t open this sign-in link."
    : "An MCP tool asked for input. The request was cancelled because cloud workspaces cannot answer it yet. Run this tool in a Local workspace.";
  return { sessionId, update: { sessionUpdate: "error_notice", noticeId: `cloud-input:${randomUUID()}`,
    code: kind === "question" ? "cloud-question-unsupported" : "cloud-mcp-elicitation-unsupported",
    severity: "warning", recoverable: true, message } };
}
