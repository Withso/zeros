// Repository Actions prompt fields, shared by Local and cloud repository settings.
// "General preferences" is `[prompts] general`; spawn-env passes it as
// ZEROS_PROMPTS_GENERAL and the gateway folds it into the first-turn
// <system_instruction> (system-instructions/). Local only. The others are
// appended to their action's brief in the renderer (shell/pr/repository-prompts.ts).

export type ActionPromptKey = "general" | "create_pr" | "code_review" | "fix_errors" | "resolve_merge_conflicts";

export const ACTION_PROMPTS: readonly { key: ActionPromptKey; label: string; hint: string; placeholder: string; rows: number }[] = [
  { key: "general", label: "General preferences", hint: "Custom instructions sent to the agent at the start of every new chat.",
    placeholder: "Add custom instructions for all agents working in this repo.", rows: 6 },
  { key: "create_pr", label: "Create PR", hint: "Added to the Create PR request.",
    placeholder: "For example, use the template in .github/pull_request_template.md.", rows: 3 },
  { key: "code_review", label: "Review", hint: "Added to Review changes requests.",
    placeholder: "For example, check tests and error handling first.", rows: 3 },
  { key: "fix_errors", label: "Fix errors", hint: "Added when you send a failing check to chat.",
    placeholder: "For example, run the failing check locally before pushing.", rows: 3 },
  { key: "resolve_merge_conflicts", label: "Resolve conflicts", hint: "Added to Resolve and Update branch requests.",
    placeholder: "For example, keep both sides of lockfile changes and reinstall.", rows: 3 },
];
