import { redactLogSecrets } from "./scrub";

/** Notice code for actions Claude's Auto mode refused without a safety check. */
export const CLAUDE_AUTO_UNCHECKED_CODE = "claude-auto-unchecked";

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

export function claudeUncheckedAutoMessage(denials: readonly Denial[]): string | undefined {
  if (denials.length === 0) return;
  return denials.length === 1
    ? `Auto mode couldn't check ${actionLabel(denials[0]!)}, so Claude didn't run it.`
    : `Auto mode couldn't check ${denials.length} actions, so Claude didn't run them.`;
}
