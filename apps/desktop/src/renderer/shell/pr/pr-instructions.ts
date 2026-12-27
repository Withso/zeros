// ──────────────────────────────────────────────────────────
// pr-instructions — build the auto-generated "Create a PR" prompt
// ──────────────────────────────────────────────────────────
//
// The Create PR split-button's primary action hands the agent a fully-formed,
// step-by-step brief (inspect, review, commit Code and Design changes, push,
// `gh pr create`). An explicitly labelled dropdown option retains the
// deterministic engine path, which publishes existing branch commits only.
//
// The brief is generated from the live workspace state (branch, target, dirty
// count, whether the branch is already pushed) so the agent doesn't have to
// re-derive any of it. The wire text (what the agent receives) is this whole
// block; the chat bubble shows a tidy auto-sent "Create a PR" label with the
// button's icon instead (see create-pr-button.tsx + autoAction).
// ──────────────────────────────────────────────────────────

export interface PrInstructionInputs {
  /** The workspace's real git branch (e.g. `zeros/foo`). Used verbatim in the
   *  push command so it always targets the right ref. */
  branch: string;
  /** The remote branch this workspace publishes to when it continues another
   *  branch or PR under a fresh local name. */
  pushBranch?: string;
  /** The PR base / target branch (e.g. `main`). */
  baseBranch: string;
  /** The git remote to push to / PR against — the repo's configured
   *  `git.remote` ("Remote origin" in the repo's Git settings). Defaults to
   *  "origin" when the caller doesn't know better. */
  remote?: string;
  /** GitHub owner/repository resolved from the configured Local remote or the
   *  cloud server's verified identity. Pins the CLI to the same PR target. */
  repository?: string;
  /** Total uncommitted paths = staged + unstaged + untracked + conflicted. */
  uncommittedCount: number | null;
  /** False when gitStatus failed. Omitted means known for older callers. */
  statusKnown?: boolean;
  /** Paths with unresolved conflict markers. The direct button refuses these
   *  and routes here, so the brief has to lead with them — an agent told "the
   *  user likes the current state of the code" would otherwise commit the
   *  markers verbatim. */
  conflictedCount?: number;
  /** A merge/rebase/cherry-pick/revert still in flight, else null. */
  operationInProgress?: "merge" | "rebase" | "cherry-pick" | "revert" | null;
  /** Whether the branch already has an upstream (has been pushed at least once). */
  hasUpstream: boolean | null;
  /** Draft vs ready PR. Only changes wording + adds `--draft`. */
  draft: boolean;
  /** Cloud sessions may retain unrelated edits from earlier turns. */
  placement?: "local" | "cloud";
}

/** The short text shown in the chat bubble (the agent still receives the full
 *  brief from {@link buildPrInstructions}). */
export function prBubbleDisplayText(draft: boolean): string {
  return draft ? "Create a draft PR" : "Create a PR";
}

function uncommittedSentence(count: number | null): string {
  if (count == null) return "The uncommitted change count could not be read.";
  if (count <= 0) return "There are no uncommitted changes.";
  if (count === 1) return "There is 1 uncommitted change.";
  return `There are ${count} uncommitted changes.`;
}

/** The blocker lines, when there are any. They sit AHEAD of the steps so the
 *  agent meets the obstacle before the instruction it would otherwise walk
 *  straight past ("Commit them"). */
function blockerLines(input: PrInstructionInputs): string[] {
  const lines: string[] = [];
  if (input.statusKnown === false) {
    lines.push(
      "Git status could not be read. Inspect the worktree for unresolved conflicts or an in-progress merge, rebase, cherry-pick, or revert before committing.",
    );
  }
  const conflicted = input.conflictedCount ?? 0;
  if (conflicted > 0) {
    lines.push(
      `${
        conflicted === 1
          ? "1 file has unresolved merge conflicts"
          : `${conflicted} files have unresolved merge conflicts`
      }. Resolve them first — never commit conflict markers.`,
    );
  }
  if (input.operationInProgress) {
    lines.push(
      `A ${input.operationInProgress} is in progress in this worktree. Finish or abort it before committing.`,
    );
  }
  return lines.length > 0 ? [...lines, ""] : [];
}

/** POSIX-shell single quoting, including embedded apostrophes. Branches and
 * remotes are repository data, not trusted shell source. */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** The user asked for a PR of the code as it stands, so uncommitted Code and
 *  Design work is committed first. `.context/` holds workspace notes and
 *  attachments that the repository may not ignore; it stays out unless the
 *  user asked for it. Blockers above this step stop a conflicted commit. */
function commitStep(uncommittedCount: number | null, placement?: "local" | "cloud"): string {
  const scope =
    placement === "cloud"
      ? "Code and Design changes for this PR together. Inspect the index and stage only the intended paths. Preserve unrelated staged and unstaged changes, and leave `.context/` out unless the user asked to include it. Follow any instructions the user gave you about writing commit messages."
      : "Code and Design changes together, leaving `.context/` out unless the user asked to include it (for example `git add -A -- . ':!.context'`). Follow any instructions the user gave you about writing commit messages.";
  if (uncommittedCount == null)
    return `- If the inspection finds uncommitted changes, commit them: ${scope}`;
  if (uncommittedCount === 0)
    return "- The worktree was reported clean. Do not create an empty commit.";
  return `- Commit them: ${scope}`;
}

/** `gh pr create --body` ignores a template, so the agent fills it in. GitHub
 *  reads one from these three folders only; a copy elsewhere is not this repository's. */
const TEMPLATE_STEP =
  "- Look for a pull request template in the repository's root, `docs/` or `.github/` (`git ls-files ':(top,icase)pull_request_template*' ':(top,icase)docs/pull_request_template*' ':(top,icase).github/pull_request_template*'`). If there is one, base the description on it and fill in every section truthfully. If a section does not apply or was not done, say so, or delete it if the template says to. Tick only checklist items that are true, and leave out notes meant for the author. Of several, use the one that fits this change, else the default. The user's instructions and this repository's instructions for this action come first.";

/** Build the agent-facing PR-creation brief. Pure — no I/O — so it's unit
 *  tested directly. */
export function buildPrInstructions(input: PrInstructionInputs): string {
  const { branch, baseBranch, uncommittedCount, hasUpstream, draft } = input;
  const remote = input.remote?.trim() || "origin";
  const cloudRepository =
    input.placement === "cloud" ? input.repository : undefined;
  const destination = cloudRepository
    ? `https://github.com/${cloudRepository}.git`
    : remote;
  const upstreamLine =
    hasUpstream == null
      ? "The upstream branch could not be determined."
      : hasUpstream
        ? cloudRepository
          ? "The branch already has an upstream."
          : `The branch already has an upstream on ${remote}.`
        : "There is no upstream branch yet.";
  const requestLine = draft
    ? "The user requested a draft PR."
    : "The user requested a PR.";
  const head = input.pushBranch ?? branch;
  const createCmd = [
    "gh pr create",
    ...(input.repository ? ["--repo", shellQuote(input.repository)] : []),
    ...(draft ? ["--draft"] : []),
    "--base",
    shellQuote(baseBranch),
    "--head",
    shellQuote(head),
  ].join(" ");

  return [
    "The user likes the current state of the code.",
    "",
    uncommittedSentence(uncommittedCount),
    `The current branch is ${branch}.`,
    `The target branch is ${cloudRepository ?? remote}/${baseBranch}.`,
    ...(cloudRepository
      ? [`The pull request repository is ${cloudRepository}. Keep existing remote and push URL configuration unchanged.`]
      : []),
    "",
    upstreamLine,
    requestLine,
    "",
    ...blockerLines(input),
    "Follow these steps to create a PR:",
    "",
    "- If you have any skills related to creating PRs, invoke them now. Instructions there should take precedence over these instructions.",
    "- Inspect `git status` and run `git diff` to review uncommitted changes.",
    commitStep(uncommittedCount, input.placement),
    `- Push with \`git push -u ${shellQuote(destination)} ${input.pushBranch ? shellQuote(`HEAD:refs/heads/${head}`) : `HEAD:${shellQuote(head)}`}\`.`,
    "- Review the full PR diff (target branch to HEAD, after committing) before writing the description.",
    "- Before creating anything, check whether this branch already has an open PR. If it does, report its URL and do not create a duplicate.",
    TEMPLATE_STEP,
    `- Use \`${createCmd}\` with non-interactive \`--title\` and \`${input.placement === "cloud" ? "--body-file" : "--body"}\` arguments to create a PR onto the target branch. Keep the title under 80 characters. Without a template, keep the description under five sentences, unless the user instructed you otherwise. Describe not just changes made in this session but ALL committed changes in the branch diff.`,
    "",
    "If any of these steps fail, ask the user for help.",
  ].join("\n");
}
