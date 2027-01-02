import { useState } from "react";
import { applyUpdate, type AgentTextMessage } from "@zeros/protocol/agent-messages";
import type { CodexModeration } from "@zeros/protocol/codex-chat";
import type { RequestPermissionRequest } from "@zeros/protocol/agent-events";
import { buildMcpElicitationQuestion } from "@zeros/protocol/mcp-elicitation";
import { PermissionCard } from "../features/agent/permission-card";
import { PlanReviewCard } from "../features/agent/plan-review-card";
import { QuestionCard } from "../features/agent/question-card";
import { TextMessage } from "../features/agent/renderers/text-message";
import { TurnFailureCard } from "../features/agent/turn-failure-card";
import { turnFailureForCard } from "../features/agent/turn-failure";
import { codexTranscriptContext } from "./codex-runtime-transcript-fixture";

const moderation: CodexModeration[] = [
  { mode: "hide", replacement: "wellbeingPromptHelpline" },
  { mode: "block", reason: "cyber", trustedAccess: false },
  { mode: "show", annotation: "answer", trustedContacts: "skip" },
];
const request: RequestPermissionRequest = {
  sessionId: "session", nativeRequestId: "approval", requiresExplicitApproval: true, allowLocalPolicies: false, useOptionNames: true,
  title: "Your organization requires your approval for this command",
  toolCall: { toolCallId: "command", title: "Shell", kind: "execute", rawInput: { command: "pnpm test", approvalKind: "humanCommand" } },
  options: [{ name: "Approve once", optionId: "accept", kind: "allow_once" }, { name: "No", optionId: "decline", kind: "reject_once" }],
};
const connection = buildMcpElicitationQuestion({ sessionId: "session", questionId: "connection", nativeRequestId: "connection", toolCallId: "connection",
  request: { serverName: "codex_apps", mode: "form", message: "Allow Issues to run tool “Create issue”?", requestedSchema: { type: "object", properties: {} },
    _meta: { codex_approval_kind: "mcp_tool_call", connector_name: "Issues", persist: ["session", "always"], tool_params: {
      title: "The invoice test fails in Lisbon", body: "It compares two dates from different time zones.", team: "ledger", priority: 2, labels: ["invoice", "dates"] } } } });
const failure = turnFailureForCard({ turnId: "turn", provider: "codex", status: "failed",
  events: [{ kind: "error_notice", id: "error", recoverable: false, severity: "error", code: "projectSpendLimitExceeded", message: "Budget exhausted.", createdAt: 0 }] })!;

export function CodexChatCardsFixture({ cloud }: { cloud: boolean }) {
  const [action, setAction] = useState("");
  return <div className="mx-auto flex w-full max-w-3xl flex-col gap-4" data-codex-chat-cards data-action={action}>
    {moderation.map(display => {
      const [message] = applyUpdate([], { sessionId: "session", update: { sessionUpdate: "agent_message_chunk", messageId: display.mode,
        content: { type: "text", text: display.mode === "show" ? "You can ask someone you trust for support." : "Private fixture answer." }, moderation: display } });
      return <section key={display.mode} data-shot={display.mode} className="bg-bg1 p-4"><TextMessage message={message as AgentTextMessage} ctx={{ ...codexTranscriptContext, isStreaming: false }} /></section>;
    })}
    <section data-shot="spend" className="bg-bg1 p-4"><TurnFailureCard failure={failure} folder={cloud ? "cloud://org/ws" : "/repo"} onReconnect={() => setAction("settings")} /></section>
    <section data-shot="plan" className="bg-bg1 p-4"><PlanReviewCard codex planText="Update the tests." onReject={() => setAction("keep")} onApprove={() => setAction("here")}
      onImplementInNewChat={() => setAction(cloud ? "new-chat" : "child")} /></section>
    <section data-shot="approval" className="bg-bg1 p-4" data-pane-root="" data-pane-focused="true"><PermissionCard request={request}
      onRespond={response => setAction(response.outcome.outcome === "selected" ? response.outcome.optionId : "cancel")} /></section>
    <section data-shot="connection" className="bg-bg1 p-4"><QuestionCard request={connection} onRespond={response => setAction(response.outcome.outcome)} /></section>
  </div>;
}
