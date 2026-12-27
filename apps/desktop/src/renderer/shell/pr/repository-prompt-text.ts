// Repository Actions prompts (`[prompts]` code_review, create_pr, fix_errors,
// resolve_merge_conflicts). Each is appended to the built-in brief, never a
// replacement, so the brief's target branch, remote and fork wording still
// decide where the agent pushes.

import { getBuiltinCommands } from "@zeros/protocol/builtin-commands";

export type RepositoryPromptKey = "code_review" | "create_pr" | "fix_errors" | "resolve_merge_conflicts";
export type RepositoryPrompts = Partial<Record<RepositoryPromptKey, string>>;

const KEYS: readonly RepositoryPromptKey[] = ["code_review", "create_pr", "fix_errors", "resolve_merge_conflicts"];
export const NO_REPOSITORY_PROMPTS: RepositoryPrompts = Object.freeze({});

export function repositoryPromptsFrom(effective: Record<string, unknown> | undefined): RepositoryPrompts {
  const prompts = effective?.prompts;
  if (!prompts || typeof prompts !== "object" || Array.isArray(prompts)) return NO_REPOSITORY_PROMPTS;
  const found: RepositoryPrompts = {};
  for (const key of KEYS) {
    const value = (prompts as Record<string, unknown>)[key];
    if (typeof value === "string" && value.trim()) found[key] = value.trim();
  }
  return Object.keys(found).length ? found : NO_REPOSITORY_PROMPTS;
}

export function withRepositoryInstructions(brief: string, instructions: string | undefined): string {
  const extra = instructions?.trim();
  return extra ? `${brief}\n\nThis repository's instructions for this action:\n${extra}` : brief;
}

const REVIEW_BRIEF = "including uncommitted ones. Look for bugs, regressions and missing tests. List findings by severity with file and line. Don't change any files.";

/** A message from the Review button. The chat shows its label, and only the request behind it tells. */
export const isReviewRequest = ({ text, retryText }: { text: string; retryText?: string }): boolean =>
  retryText !== text && !!retryText?.includes(REVIEW_BRIEF);

/** Claude and Codex ship `/review`; their review model and Codex's native
 *  reviewer apply only to the bare command, so extra instructions (and agents
 *  without the command) use a written request instead. */
export function buildReviewRequest(args: {
  agentId: string | null | undefined;
  baseBranch: string;
  instructions?: string;
}): { text: string; displayText?: string } {
  const extra = args.instructions?.trim();
  const command = getBuiltinCommands(args.agentId).some((entry) => entry.name === "review");
  if (command && !extra) return { text: "/review" };
  return {
    text: withRepositoryInstructions(
      `Review the changes on this branch against ${args.baseBranch}, ${REVIEW_BRIEF}`,
      extra,
    ),
    displayText: "Review changes",
  };
}
