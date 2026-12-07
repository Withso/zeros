import { DIRECT_GITHUB_PR_PARTS, type DirectGithubPrPart, type DirectGithubPrReadParams, type DirectGithubPrReadResult } from "@zeros/protocol/cloud-v2-reads";
// The control plane's own GitHub reads, copied into ./vendor (sync-github-reads.mjs keeps it identical): a part read
// here is the value the control-plane PR route returns for the same PR (github-pr-service.ts), with the same PR
// identity check (validatePull). Never import control-plane source: the runtime packager stages only this app.
import { CloudGithubApi, type CloudGithubPrTarget } from "./vendor/github-api.js";
import { CloudGithubReviewApi } from "./vendor/github-review-api.js";

export const GITHUB_API_BASE_URL = "https://api.github.com";

/** The checkout a read is for: the workspace's first repository, as this worker has it now. */
export type DirectGithubCheckout = { workspaceId: string; repository: string; repositoryId: string; branch: string; baseBranch: string; headSha: string | null };
export type DirectGithubReadDeps = {
  /** The workspace owner's GitHub token for `gh` (the identity the control-plane route reads with). */
  token(): Promise<string>;
  fetch?: typeof fetch;
  apiBaseUrl?: string;
};

/** Thrown when the request's pin is not this checkout: the client reads through the control plane instead. */
export class DirectGithubRefused extends Error {}

/** One github.prRead: every asked part this worker can read exactly as the control-plane route would; any other part,
 * and every part of a PR that is not the checkout branch's own, is declined. */
export async function readDirectGithubPr(params: DirectGithubPrReadParams, checkout: DirectGithubCheckout,
  deps: DirectGithubReadDeps): Promise<DirectGithubPrReadResult> {
  if (checkout.repositoryId !== params.expected.repositoryId || checkout.branch !== params.expected.branch) throw new DirectGithubRefused();
  let target: CloudGithubPrTarget = { repository: checkout.repository, repositoryId: checkout.repositoryId, branch: checkout.branch, baseBranch: checkout.baseBranch };
  const reply: DirectGithubPrReadResult = { target: { repository: checkout.repository, repositoryId: checkout.repositoryId, branch: checkout.branch,
    baseBranch: checkout.baseBranch, headSha: checkout.headSha }, pull: null, declined: [] };
  const declineAll = () => ({ ...reply, declined: [...params.parts] });
  let api: CloudGithubApi;
  try {
    const token = await deps.token();
    // A conditional (ETag) cache per workspace, repository, branch and token, as the control plane keys its own.
    const base = new CloudGithubApi({ apiBaseUrl: deps.apiBaseUrl ?? GITHUB_API_BASE_URL, token, assertCurrent: async () => {},
      ...(deps.fetch ? { fetch: deps.fetch } : {}), cacheScope: JSON.stringify(["direct-github", checkout.workspaceId, checkout.repositoryId, checkout.branch]) });
    // As the route does: resolve the repository on GitHub now and read under its canonical name.
    const identity = await base.repository(target);
    api = base.withRepository(identity);
    target = { ...target, repository: identity.repository, repositoryId: identity.repositoryId };
    // validatePull: this number, based on and headed in the checkout's repository, from the checkout's branch.
    const { pull } = await api.readPull(target, params.prNumber);
    reply.pull = { number: pull.number, baseRepositoryId: String(pull.base.repo?.id), headRepositoryId: String(pull.head.repo?.id), headBranch: pull.head.ref };
  } catch {
    return declineAll();
  }
  const review = new CloudGithubReviewApi(api);
  const read = async <T>(work: () => Promise<T>): Promise<T | undefined> => { try { return await work(); } catch { return undefined; } };
  const asked = new Set(params.parts);
  const [pr, checks, commits, timeline, inline] = await Promise.all([
    asked.has("status") ? read(() => api.get(target, params.prNumber)) : undefined,
    asked.has("status") ? read(() => api.checks(target, params.prNumber)) : undefined,
    asked.has("commits") ? read(() => api.commits(target, params.prNumber)) : undefined,
    asked.has("timeline") ? read(() => api.reviews(target, params.prNumber)) : undefined,
    asked.has("inline") ? read(() => review.get(target, params.prNumber)) : undefined,
  ]);
  const values: Record<DirectGithubPrPart, Record<string, unknown> | undefined> = {
    status: pr !== undefined && checks !== undefined ? { pr, checks } : undefined,
    commits: commits !== undefined ? { commits } : undefined,
    timeline: timeline !== undefined ? { timeline } : undefined,
    inline: inline !== undefined ? { inline } : undefined,
  };
  for (const part of DIRECT_GITHUB_PR_PARTS) {
    if (!asked.has(part)) continue;
    const value = values[part];
    if (value) Object.assign(reply, value); else reply.declined.push(part);
  }
  return reply;
}
