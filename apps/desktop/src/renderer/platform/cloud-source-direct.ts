// A cloud create's source picker reads the repository's branches and open pull requests on this Mac, as the
// organization's cloud GitHub connection account (Electron main, with this Mac's GitHub App credential for that
// account). When main declines (another method or account here) or outside Electron, the control plane reads them as
// that connection. The Local engine's GitHub method is a different connection and is never used for cloud.

import { z } from "zod";
import { cloudRequestCensus } from "./cloud-request-census";
import { cloudAccountRequest } from "./cloud-workspaces";
import { isElectron, nativeInvoke } from "./runtime";

export type CloudSourceBranch = { name: string; isDefault: boolean };
export type CloudSourcePr = { number: number; title: string; url: string; isDraft: boolean; headBranch: string;
  baseBranch: string; headRepository: string | null };

/** Only for a control plane without the route (its 404 `not_found`), where this Mac's credential is the only reader. */
export const CLOUD_SOURCE_UNAVAILABLE =
  "Connect the GitHub App on this Mac with the same GitHub account as Cloud to list branches and pull requests.";
const TRY_AGAIN = "Branches and pull requests couldn't be loaded. Try again.";
const RECONNECT = "Cloud's GitHub connection expired. Reconnect it in Settings → GitHub.";
export const RATE_LIMITED = "GitHub's rate limit was reached. Try again in a few minutes.";
const REPOSITORY_UNAVAILABLE = "Cloud's GitHub connection can't read this repository. Check repository access in Settings → GitHub.";
// The route's codes are a fixed set; its message text is never shown.
export const CLOUD_COPY: Record<string, string> = {
  not_found: CLOUD_SOURCE_UNAVAILABLE,
  github_connection_required: "Connect GitHub for Cloud in Settings → GitHub to list branches and pull requests.",
  github_authorization_expired: RECONNECT,
  github_authorization_changed: RECONNECT,
  github_sso_required: "Authorize Cloud's GitHub connection for this organization's single sign-on in GitHub, then try again.",
  github_repository_unavailable: REPOSITORY_UNAVAILABLE,
  github_rate_limited: RATE_LIMITED,
  rate_limited: RATE_LIMITED,
};

const part = /^[A-Za-z0-9_.-]{1,100}$/;
const isSlug = (value: string) => {
  const parts = value.split("/");
  return parts.length === 2 && parts.every(item => part.test(item) && item !== "." && item !== "..");
};
const branch = z.string().min(1).max(255);
/** The two lists as Zeros gives them: Cloud's, and those of a repository on a person's own computer. */
export const BranchesSchema = z.object({ branches: z.array(z.object({ name: branch, isDefault: z.boolean() }).strip()).max(100) });
export const PrsSchema = z.object({ pullRequests: z.array(z.object({
  number: z.number().int().positive(), title: z.string().max(1_000), isDraft: z.boolean(), headBranch: branch, baseBranch: branch,
  url: z.string().max(300).regex(/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/[1-9][0-9]{0,9}$/),
  headRepository: z.string().refine(isSlug).nullable(),
}).strip().refine(pr => pr.url.endsWith(`/pull/${pr.number}`))).max(50) });

export const sourceErrorCode = (error: unknown) => (error as { code?: unknown } | null)?.code;
export function sourceError(error: unknown, copy: Readonly<Record<string, string>> = CLOUD_COPY, otherwise = TRY_AGAIN): Error {
  const code = sourceErrorCode(error);
  return new Error(typeof code === "string" && Object.hasOwn(copy, code) ? copy[code] : otherwise);
}

async function throughZeros<T>(organizationId: string, repository: string, kind: "branches" | "prs"): Promise<T> {
  if (!z.string().uuid().safeParse(organizationId).success || !isSlug(repository)) throw new Error(TRY_AGAIN);
  const base = `/v1/cloud-v2/organizations/${organizationId}/github/repositories/${repository}`;
  try {
    return (kind === "branches"
      ? (await cloudAccountRequest(`${base}/branches`, BranchesSchema)).branches
      : (await cloudAccountRequest(`${base}/pulls?state=open`, PrsSchema)).pullRequests) as T;
  } catch (error) {
    throw sourceError(error);
  }
}

async function read<T>(organizationId: string, repository: string, kind: "branches" | "prs"): Promise<T> {
  if (isElectron()) {
    const reply = await nativeInvoke<T | { declined: true }>("cloud_source_read", { organizationId, repository, kind });
    if (Array.isArray(reply)) return reply as T;
  }
  cloudRequestCensus.prRead("sources", isElectron() ? "declined" : "not_readable");
  return throughZeros<T>(organizationId, repository, kind);
}

export const readCloudSourceBranches = (organizationId: string, repository: string) =>
  read<CloudSourceBranch[]>(organizationId, repository, "branches");
export const readCloudSourcePrs = (organizationId: string, repository: string) =>
  read<CloudSourcePr[]>(organizationId, repository, "prs");
