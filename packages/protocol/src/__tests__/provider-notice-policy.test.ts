import { describe, expect, it } from "vitest";
import type { AgentErrorNoticeMessage } from "../agent-messages";
import { claudeFeedbackDisposition, codexAdvisoryText, distinctProviderLog, isLogOnlyTranscriptNotice } from "../provider-notice-policy";
import { sanitizeProviderDisplayText } from "../scrub";

const notice = (id: string, message: string, code?: string): AgentErrorNoticeMessage => ({
  kind: "error_notice", id, message, code, severity: "warning", recoverable: true, createdAt: 1,
});

describe("provider notice policy", () => {
  it.each(["warning", "configWarning", "deprecationNotice", "guardianWarning"])("hides saved Codex %s rows", kind => {
    expect(isLogOnlyTranscriptNotice(notice(`notice-turn-${kind}-0`, "Native diagnostic"))).toBe(true);
  });

  it("keeps safety and usage-stop rows visible and filters known Claude feedback", () => {
    expect(isLogOnlyTranscriptNotice(notice("notice-turn-error-0", "Review required.", "strict_safety_review"))).toBe(false);
    expect(isLogOnlyTranscriptNotice(notice("notice-claude-feedback-a", "Claude usage is available again."))).toBe(true);
    expect(isLogOnlyTranscriptNotice(notice("notice-claude-feedback-b", "Claude has reached its usage limit. Wait for the limit to reset before retrying."))).toBe(false);
    expect(claudeFeedbackDisposition("informational", { level: "error", content: "Routine" })).toBe("log");
    expect(claudeFeedbackDisposition("informational", { prevent_continuation: true })).toBe("render");
    expect(claudeFeedbackDisposition("rate_limit_event", { rate_limit_info: { status: "rejected", isUsingOverage: true } })).toBe("log");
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
