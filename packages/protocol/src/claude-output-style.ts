/** Claude Code's built-in output styles, by the exact (case-sensitive) names
 * its `outputStyle` setting accepts. "Default" means Zeros sends no style, so
 * the user's own Claude configuration still applies. */
export const CLAUDE_OUTPUT_STYLES = ["Default", "Proactive", "Concise", "Explanatory", "Learning"] as const;

export type ClaudeOutputStyle = (typeof CLAUDE_OUTPUT_STYLES)[number];

export const DEFAULT_CLAUDE_OUTPUT_STYLE: ClaudeOutputStyle = "Default";

/** Carries the choice from the app to the Claude adapter. */
export const CLAUDE_OUTPUT_STYLE_ENV_VAR = "ZEROS_CLAUDE_OUTPUT_STYLE";

export function isClaudeOutputStyle(value: unknown): value is ClaudeOutputStyle {
  return typeof value === "string" && (CLAUDE_OUTPUT_STYLES as readonly string[]).includes(value);
}
