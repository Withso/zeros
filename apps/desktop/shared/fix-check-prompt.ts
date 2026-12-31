// The brief about a failed check, for the window's Add failures to chat and for the engine's Auto-fix.

/** A repository's own prompt for an action, added to Zeros' brief and never instead of it. */
export function withRepositoryInstructions(brief: string, instructions: string | undefined): string {
  const extra = instructions?.trim();
  return extra ? `${brief}\n\nThis repository's instructions for this action:\n${extra}` : brief;
}

/** A continued workspace's own branch name differs from the branch it
 *  publishes to, so `git push origin HEAD` would publish the wrong one. */
export function publishInstruction(publish: { remote: string; branch: string } | null | undefined): string {
  // Quoted, and fully qualified so a same-named tag can't capture the push.
  const quote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
  return publish
    ? ` This workspace publishes to ${publish.remote}/${publish.branch}: push with \`git push ${quote(publish.remote)} ${quote(`HEAD:refs/heads/${publish.branch}`)}\`.`
    : "";
}

export interface GithubJob { owner: string; repo: string; id: string }
export function githubJob(detailsUrl: string | null): GithubJob | null {
  const job = detailsUrl?.match(
    /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/actions\/runs\/\d+\/job\/(\d+)(?:[?#]|$)/,
  );
  return job ? { owner: job[1]!, repo: job[2]!, id: job[3]! } : null;
}
export const jobLogCommand = ({ owner, repo, id }: GithubJob): string => `\`gh api repos/${owner}/${repo}/actions/jobs/${id}/logs\``;
export const LOG_WHILE_RUNNING = "This works while other jobs are still running.";
export const logOnDetailsPage = (prNumber: number): string =>
  `Open the failing check’s own log from its details page. Run \`gh pr checks ${prNumber}\` to find the check if needed.`;
export const FIX_ROOT_CAUSE = "Fix the root cause, verify the fix locally (build/tests), and commit and push so the check re-runs.";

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
  const job = githubJob(detailsUrl);
  return withRepositoryInstructions([
    `The CI check \`${checkName}\` is failing on PR #${prNumber} (branch \`${branch}\`).`,
    detailsUrl ? `Details: ${detailsUrl}` : null,
    job ? `Read the failed job’s log with ${jobLogCommand(job)}. ${LOG_WHILE_RUNNING}` : logOnDetailsPage(prNumber),
    FIX_ROOT_CAUSE,
  ]
    .filter(Boolean)
    .join(" "), args.instructions);
}
