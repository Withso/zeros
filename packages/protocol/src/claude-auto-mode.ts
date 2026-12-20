import type { RequestPermissionRequest } from "./agent-events";
import { redactLogSecrets } from "./scrub";

/** Notice code for actions Claude's Auto mode refused without a safety check. */
export const CLAUDE_AUTO_UNCHECKED_CODE = "claude-auto-unchecked";
/** Notice code for actions refused outside Auto mode because nobody could
 * approve them (`nobody_to_ask`, SDK 0.3.353); switching modes doesn't help. */
export const CLAUDE_APPROVAL_UNAVAILABLE_CODE = "claude-approval-unavailable";

type UncheckedGate = Pick<RequestPermissionRequest, "requiresExplicitApproval" | "allowLocalPolicies" | "approveOnce" | "title">;

/** Request fields for a call Claude SDK 0.3.341+ hands to a person because
 * Auto mode's safety check could not run (`askWhenAutoModeCannotCheck`).
 * Claude drops permission updates sent with that allow, so the gate offers
 * only Approve once or No and saved chat policies never answer it. */
export function claudeAutoUncheckedGate(options: object): UncheckedGate {
  return (options as { autoModeUnchecked?: unknown }).autoModeUnchecked === true
    ? { requiresExplicitApproval: true, allowLocalPolicies: false, approveOnce: true, title: "Auto mode couldn't check this" }
    : {};
}

type Denial = { tool_name?: unknown; tool_input?: unknown; auto_mode_unchecked?: unknown };

/** Claude SDK 0.3.337 marks `permission_denials` entries that Auto mode refused
 * because its check could not run, rather than because it judged them unsafe. */
export function claudeUncheckedAutoDenials(denials: unknown): Denial[] {
  return Array.isArray(denials)
    ? denials.filter((denial): denial is Denial =>
      !!denial && typeof denial === "object" && typeof (denial as Denial).auto_mode_unchecked === "string")
    : [];
}

function actionLabel(denial: Denial): string {
  const input = denial.tool_input && typeof denial.tool_input === "object" ? denial.tool_input as Record<string, unknown> : {};
  const subject = [input.command, input.file_path, input.path, input.url, denial.tool_name]
    .find((value): value is string => typeof value === "string" && value.trim() !== "");
  if (!subject) return "an action";
  const line = redactLogSecrets(subject.trim().split("\n")[0]!);
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
}

const nobodyToAsk = (denials: readonly Denial[]) =>
  denials.length > 0 && denials.every((denial) => denial.auto_mode_unchecked === "nobody_to_ask");

export function claudeUncheckedAutoCode(denials: readonly Denial[]): string {
  return nobodyToAsk(denials) ? CLAUDE_APPROVAL_UNAVAILABLE_CODE : CLAUDE_AUTO_UNCHECKED_CODE;
}

export function claudeUncheckedAutoMessage(denials: readonly Denial[]): string | undefined {
  if (denials.length === 0) return;
  if (nobodyToAsk(denials)) return denials.length === 1
    ? `${actionLabel(denials[0]!)} needed approval and nobody could be asked, so Claude didn't run it.`
    : `${denials.length} actions needed approval and nobody could be asked, so Claude didn't run them.`;
  return denials.length === 1
    ? `Auto mode couldn't check ${actionLabel(denials[0]!)}, so Claude didn't run it.`
    : `Auto mode couldn't check ${denials.length} actions, so Claude didn't run them.`;
}
