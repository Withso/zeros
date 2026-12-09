import { describe, expect, it } from "vitest";
import type { AgentErrorNoticeMessage } from "../agent-messages";
import { applyUpdate, decodeStoredAgentMessage } from "../agent-messages";
import { claudeFeedbackDisposition, codexAdvisoryText, codexHookDisposition, distinctProviderLog, isQuietProviderUpdate, isQuietTranscriptNotice } from "../provider-notice-policy";
import { sanitizeProviderDisplayText } from "../scrub";

const notice = (id: string, message: string, code?: string): AgentErrorNoticeMessage => ({
  kind: "error_notice", id, message, code, severity: "warning", recoverable: true, createdAt: 1,
});

describe("provider notice policy", () => {
  it.each(["warning", "configWarning", "deprecationNotice", "guardianWarning"])("hides saved Codex %s rows", kind => {
    expect(isQuietTranscriptNotice(notice(`notice-turn-${kind}-0`, "Native diagnostic"))).toBe(true);
  });

  it("keeps safety and usage-stop rows visible and filters known Claude feedback", () => {
    expect(isQuietTranscriptNotice(notice("notice-turn-error-0", "Review required.", "strict_safety_review"))).toBe(false);
    expect(isQuietTranscriptNotice(notice("notice-claude-feedback-a", "Claude usage is available again."))).toBe(true);
    expect(isQuietTranscriptNotice(notice("notice-claude-feedback-b", "Claude has reached its usage limit. Wait for the limit to reset before retrying."))).toBe(false);
    expect(claudeFeedbackDisposition("informational", { level: "error", content: "Routine" })).toBe("log");
    expect(claudeFeedbackDisposition("informational", { prevent_continuation: true })).toBe("render");
    expect(claudeFeedbackDisposition("rate_limit_event", { rate_limit_info: { status: "rejected", isUsingOverage: true } })).toBe("render");
    for (const status of ["allowed", "allowed_warning"]) {
      expect(claudeFeedbackDisposition("rate_limit_event", { rate_limit_info: { status } })).toBe("diagnostic");
      expect(claudeFeedbackDisposition("rate_limit_event", { rate_limit_info: { status, overageInUse: true } })).toBe("diagnostic");
    }
    expect(claudeFeedbackDisposition("session_writes_lost", { error_code: "ENOSPC", lost: ["transcript"] })).toBe("log");
  });

  it.each(["local", "cloud"] as const)("shows stopped hooks in older %s transcripts", source => {
    expect(codexHookDisposition(true, "stopped")).toBe("render");
    const hook = { kind: "tool", id: "hook-1", toolCallId: "hook-1", title: "Hook · preToolUse",
      toolKind: "other", status: "completed", createdAt: 1, rawInput: { eventName: "preToolUse" },
      rawOutput: { status: "stopped" } };
    const row = { msgId: hook.id, kind: hook.kind, createdAt: hook.createdAt, payload: JSON.stringify(hook) };
    expect(isQuietTranscriptNotice(decodeStoredAgentMessage(row, source)!)).toBe(false);
    expect(isQuietTranscriptNotice(decodeStoredAgentMessage({ ...row, payload: JSON.stringify({
      ...hook, rawOutput: { status: "completed" },
    }) }, source)!)).toBe(true);
  });

  it("keeps a refusal fallback visible even if an earlier build marked it quiet", () => {
    const update = { sessionUpdate: "model_fallback", provider: "claude", fromModel: "claude-opus-5",
      toModel: "claude-sonnet-4-5", reason: "refusal", scope: "local", display: "quiet",
      noticeId: "fallback" } as const;
    expect(isQuietProviderUpdate(update)).toBe(false);
    const [saved] = applyUpdate([], { sessionId: "session", update });
    expect(isQuietTranscriptNotice(saved)).toBe(false);
    expect(isQuietTranscriptNotice({ ...saved, display: undefined } as typeof saved)).toBe(false);
  });

  it("uses real config warning fields and deduplicates the resulting lines", () => {
    const logs: string[] = [];
    const log = distinctProviderLog(message => logs.push(message));
    const diagnostic = codexAdvisoryText("configWarning", { message: {}, summary: "Option changed.", details: "Defaults restored." });
    log(diagnostic!);
    log(diagnostic!);
    expect(logs).toEqual(["Codex configWarning: Option changed. Defaults restored."]);
  });
});

describe("provider display sanitizer", () => {
  it("strips ANSI, unwraps a JSON error, and removes stack frames", () => {
    const body = JSON.stringify({ error: { message: "Try again.\n    at retry (/tmp/client.mjs:2:5)", debug: "hidden" } });
    const decorated = `\u001b[31mAPI Error: 500 ${body}\u001b[0m\n   at run (/tmp/app.mjs:1:2)`;
    expect(sanitizeProviderDisplayText(decorated)).toBe("Try again.");
  });

  it("preserves ordinary instructions with braces", () => {
    expect(sanitizeProviderDisplayText("Replace {model} in Settings.")).toBe("Replace {model} in Settings.");
  });

  it("drops diagnostic fields in envelopes with a string error or no message", () => {
    expect(sanitizeProviderDisplayText('API Error: 500 {"error":"Retry shortly.","debug":"hidden"}')).toBe("Retry shortly.");
    expect(sanitizeProviderDisplayText('API Error: 500 {"error":{"type":"internal_error"}}')).toBe("The provider reported an error.");
  });
});
