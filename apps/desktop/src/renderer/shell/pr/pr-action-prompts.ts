// ──────────────────────────────────────────────────────────
// pr-action-prompts — chat prompts fired by the PR island's buttons
// ──────────────────────────────────────────────────────────
//
// The island's Resolve / Commit & Push / Update-branch buttons send a prompt
// to the active chat so the agent does the git work (everything else acts
// directly in the engine — see PrIslandActionBehavior). Prompt wording is a
// user-visible compatibility contract; only the base branch and named remote
// are interpolated.
// ──────────────────────────────────────────────────────────

import type { AutoActionKind } from "../../features/agent/auto-action";
import type { PrIslandActionKind } from "./pr-status";
import { withRepositoryInstructions } from "./repository-prompt-text";

export interface PrActionContext {
  commitOnly?: boolean;
  /** The PR base / target branch (e.g. `main`) — the only required workspace
   *  value interpolated into prompt wording. */
  baseBranch: string;
  /** The repo's configured `git.remote` ("Remote origin" in the repo's Git
   *  settings). Defaults to "origin" when the caller doesn't know better. */
  remote?: string;
  /** Where a workspace continuing a branch or PR publishes, from Git status. */
  publish?: { remote: string; branch: string } | null;
  /** A fork pull request this workspace continues, from Git status. */
  fork?: { repository: string; branch: string } | null;
}

/** A fork's pull request branch is in another repository, and a push would
 *  instead create a new branch in this one: the agent commits and stops. */
export function forkNotice(fork: PrActionContext["fork"]): string {
  return fork
    ? ` Don't push: this pull request's branch ${fork.branch} is in ${fork.repository}, which Zeros can't push to, and pushing here would create a new branch in this repository instead.`
    : "";
}

/** A continued workspace's own branch name differs from the branch it
 *  publishes to, so `git push origin HEAD` would publish the wrong one. */
export function publishInstruction(publish: PrActionContext["publish"]): string {
  // Quoted, and fully qualified so a same-named tag can't capture the push.
  const quote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
  return publish
    ? ` This workspace publishes to ${publish.remote}/${publish.branch}: push with \`git push ${quote(publish.remote)} ${quote(`HEAD:refs/heads/${publish.branch}`)}\`.`
    : "";
}

/** Build the prompt for a prompt-behavior action. Returns null for actions
 *  that aren't prompts — push / pull / ready-for-review / merge / continue /
 *  archive act directly in the engine, and show-checks is pure navigation.
 *  Keep returned text stable because it is persisted in chat history. */
export function buildActionPrompt(
  kind: PrIslandActionKind,
  ctx: PrActionContext,
): string | null {
  const { baseBranch } = ctx;
  const remote = ctx.remote?.trim() || "origin";
  const publish = publishInstruction(ctx.publish);
  const fork = forkNotice(ctx.fork);
  switch (kind) {
    case "resolve":
      if (ctx.commitOnly) return "Resolve the merge conflicts in this workspace. Then, commit your changes.";
      return fork
        ? `Merge the remote branch (${baseBranch}) into your branch and resolve conflicts. Then, commit your changes.${fork}`
        : `Merge the remote branch (${baseBranch}) into your branch and resolve conflicts. Then, commit and push your changes${publish ? "." + publish : ""}`;
    case "commit-and-push":
      if (ctx.commitOnly) return "Commit all changes.";
      return fork ? `Commit all changes.${fork}` : `Commit and push all changes${publish ? "." + publish : ""}`;
    case "update-from-base":
      return fork
        ? `Merge ${remote}/${baseBranch} into this branch and resolve conflicts if any. Then commit.${fork}`
        : `Merge ${remote}/${baseBranch} into this branch and resolve conflicts if any. Then push.${publish}`;
    // Direct actions / navigation — no prompt.
    case "push":
    case "pull":
    case "ready-for-review":
    case "continue":
    case "merge":
    case "archive":
    case "show-checks":
    case "merge-when-ready":
    case "cancel-auto-merge":
      return null;
  }
}

const BUTTON_REQUESTS = [
  /^Open a (?:draft )?pull request\.$/,
  /^Commit (?:and push )?all changes\.?(?:$| This workspace publishes to | Don't push: )/,
  /^Resolve the merge conflicts in this workspace\. Then, commit your changes\./,
  /^Merge the remote branch \(.+?\) into your branch and resolve conflicts\. /,
  /^Merge \S+ into this branch and resolve conflicts if any\. /,
];
/** Another computer keeps only the words of a message, so they alone tell that a button wrote it. */
export const isButtonRequest = (text: string): boolean => BUTTON_REQUESTS.some(request => request.test(text));

/** The short label an auto-sent action bubble shows (the agent receives the
 *  full {@link buildActionPrompt} text) + the `autoAction` kind stamped on the
 *  message so the renderer picks the matching icon. Null for non-prompt
 *  actions. */
export function promptActionBubble(
  kind: PrIslandActionKind,
): { label: string; autoAction: AutoActionKind } | null {
  switch (kind) {
    case "resolve":
      return { label: "Resolve", autoAction: "resolve" };
    case "commit-and-push":
      return { label: "Commit & Push", autoAction: "commit-and-push" };
    case "update-from-base":
      return { label: "Update branch", autoAction: "update-branch" };
    default:
      return null;
  }
}

// ── Review tab: Add-to-chat text builders ─────────────────
//
// These COMPOSE text that lands in the composer (ENQUEUE_COMPOSER_APPEND) —
// the user reviews/edits and sends, so they read as a complete brief rather
// than an auto-fired command.

/** "Add to chat" on a FAILING check row — a fix-it brief with everything the
 *  agent needs to find the log and land a fix. */
export function buildFixCheckPrompt(args: {
  checkName: string;
  prNumber: number;
  branch: string;
  detailsUrl: string | null;
  /** The repository's Fix errors prompt, appended after the brief. */
  instructions?: string;
}): string {
  const { checkName, prNumber, branch, detailsUrl } = args;
  const job = detailsUrl?.match(
    /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/actions\/runs\/\d+\/job\/(\d+)(?:[?#]|$)/,
  );
  const logInstructions = job
    ? `Read the failed job’s log with \`gh api repos/${job[1]}/${job[2]}/actions/jobs/${job[3]}/logs\`. This works while other jobs are still running.`
    : `Open the failing check’s own log from its details page. Run \`gh pr checks ${prNumber}\` to find the check if needed.`;
  return withRepositoryInstructions([
    `The CI check \`${checkName}\` is failing on PR #${prNumber} (branch \`${branch}\`).`,
    detailsUrl ? `Details: ${detailsUrl}` : null,
    logInstructions,
    "Fix the root cause, verify the fix locally (build/tests), and commit and push so the check re-runs.",
  ]
    .filter(Boolean)
    .join(" "), args.instructions);
}

/** "Add to chat" on a review/comment card — quoted context the user can add
 *  instructions under. */
export function buildReviewCommentContext(args: {
  prNumber: number;
  /** `owner/repo`, when known, so the agent looks in the right repository. */
  repository?: string | null;
  author: string;
  /** Review verdict (APPROVED / CHANGES_REQUESTED / …) or "" for comments. */
  state?: string;
  body: string;
}): string {
  const { prNumber, repository, author, state, body } = args;
  const verdict =
    state && state !== "COMMENTED"
      ? ` (${state.replace(/_/g, " ").toLowerCase()})`
      : "";
  const quoted = body
    .split("\n")
    .map((l) => `> ${l}`)
    .join("\n");
  return `PR ${repository ?? ""}#${prNumber} — @${author}${verdict}:\n${quoted}\n\n`;
}
