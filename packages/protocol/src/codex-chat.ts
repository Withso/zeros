export type CodexModeration =
  | { mode: "show"; annotation?: "answer" | "prompt"; trustedContacts?: "check" | "skip" }
  | { mode: "hide"; replacement?: "wellbeingPromptHelpline" }
  | { mode: "block"; reason?: "protection" | "cyber"; protectionType?: string; trustedAccess?: boolean };

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

export function codexModeration(value: unknown): CodexModeration | undefined {
  if (value == null) return undefined;
  const moderation = record(value);
  if (moderation.moderated === false && moderation.display == null) return undefined;
  const display = record(moderation.display);
  if (display.version !== 1) return { mode: "hide" };
  if (display.mode === "show") {
    const annotation = record(display.annotation);
    return { mode: "show", ...(annotation.kind === "wellbeingHelpline" && (annotation.subject === "answer" || annotation.subject === "prompt") ? { annotation: annotation.subject } : {}),
      ...(display.trustedContacts === "check" || display.trustedContacts === "skip" ? { trustedContacts: display.trustedContacts } : {}) };
  }
  if (display.mode === "block") {
    const reason = record(display.reason);
    return { mode: "block", ...(reason.kind === "protection" ? { reason: "protection", ...(typeof reason.protectionType === "string" ? { protectionType: reason.protectionType } : {}) } :
      reason.kind === "cyber" ? { reason: "cyber", ...(typeof reason.trustedAccess === "boolean" ? { trustedAccess: reason.trustedAccess } : {}) } : {}) };
  }
  return { mode: "hide", ...(display.mode === "hide" && record(display.replacement).kind === "wellbeingPromptHelpline" ? { replacement: "wellbeingPromptHelpline" } : {}) };
}

/** A message declared moderated when it starts is held until its completed
 * snapshot; any other message streams and is replaced if completion hides it. */
export function codexModerationHeld(value: unknown): boolean {
  const display = codexModeration(value);
  return !!display && (display.mode !== "show" || record(value).moderated === true);
}

export function moderationNotice(display: CodexModeration): string {
  if (display.mode === "show") return display.annotation ? "Codex recommends contacting a wellbeing helpline." : "";
  if (display.mode === "hide") return "This response isn't shown" + (display.replacement ? "\nCodex recommends contacting a wellbeing helpline." : "");
  if (display.reason === "cyber") return "Response blocked\nCybersecurity policy." + (display.trustedAccess === false ? " Ask your organization admin about trusted access." : "");
  if (display.reason === "protection") return "Response blocked\nProtection policy" + (display.protectionType ? " · " + display.protectionType : ".");
  return "Response blocked";
}

const terminalAdvice = {
  bioPolicy: "Codex blocked this request under its biological safety policy. Revise the request.",
  inferenceHookDenied: "A policy hook denied this request. Review the configured policy.",
  apiKeySpendLimitExceeded: "This API key reached its spending limit. Review the key’s budget.",
  projectSpendLimitExceeded: "This project reached its spending limit. Review the project budget.",
  organizationSpendLimitExceeded: "This organization reached its spending limit. Review the organization budget.",
  gatewaySpendLimitExceeded: "This model gateway reached its spending limit. Review the gateway’s budget.",
};

export function codexTerminalAdvice(code: unknown): string | undefined {
  return typeof code === "string" && Object.hasOwn(terminalAdvice, code) ? terminalAdvice[code as keyof typeof terminalAdvice] : undefined;
}

/** Codex's native code for a thread that no longer fits the model's context. */
export const CODEX_CONTEXT_WINDOW_EXCEEDED = "contextWindowExceeded";

/** The native code a terminal Codex notice keeps: policy codes name their
 * advice, and a full context offers compaction. Other codes stay diagnostic. */
export function codexNoticeCode(code: unknown): string | undefined {
  return typeof code === "string" && (codexTerminalAdvice(code) || code === CODEX_CONTEXT_WINDOW_EXCEEDED) ? code : undefined;
}
