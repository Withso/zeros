import { HttpError } from "../authz.js";
import type { CloudGithubPrContext } from "./github-pr-service.js";

/** Record the PR a worker's agent reported creating: the control plane's own lookup (`gh.prSync`) selects and records
 * the branch's PR, as for a desktop. The report only prompts it; its owner and name are compared with the workspace's
 * recorded repository before any GitHub request, and its number is never trusted. */
export async function recordWorkerPullRequest(
  deps: {
    context(workspaceId: string, userId: string, repository?: string): Promise<Pick<CloudGithubPrContext, "repository">>;
    execute(workspaceId: string, userId: string, value: unknown): Promise<{ result?: unknown }>;
  },
  input: { workspaceId: string; userId: string; repository?: string; owner: string; name: string },
): Promise<{ prNumber: number | null }> {
  const context = await deps.context(input.workspaceId, input.userId, input.repository);
  if (context.repository.toLowerCase() !== `${input.owner}/${input.name}`.toLowerCase())
    throw new HttpError(409, "github_pr_identity_changed", "The pull request URL does not match this workspace repository.");
  const reply = await deps.execute(input.workspaceId, input.userId, { op: "gh.prSync", params: {},
    ...(input.repository ? { repository: input.repository } : {}) });
  const number = (reply.result as { number?: unknown } | null | undefined)?.number;
  return { prNumber: typeof number === "number" ? number : null };
}
