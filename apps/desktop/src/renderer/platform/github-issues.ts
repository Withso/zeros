// A repository's issues for Create. This Mac reads them with its own GitHub account; Zeros reads them for a
// workspace in Cloud, as the organization's cloud GitHub connection.
import { GithubIssueListSchema, GithubIssueSchema, type GithubIssue, type GithubIssueList } from "@zeros/protocol/github-issues";
import { CLOUD_COPY, sourceError, sourceErrorCode } from "./cloud-source-direct";
import { cloudAccountRequest } from "./cloud-workspaces";
import { ghIssueGet, ghIssueList, isGitErrorShape } from "./git";

/** Begins the sourceKey of a file made from an issue: `github-issue:<owner>/<name>#<number>`. */
export const ISSUE_SOURCE = "github-issue:";

export interface IssueReads {
  list(key: string, search: string): Promise<GithubIssueList>;
  read(key: string, number: number): Promise<GithubIssue>;
}

/** What GitHub shows depends on the connection: Settings is where that changes. */
export class GithubAccessError extends Error {}
const ACCESS = new Set<unknown>([
  "NOT_AUTHENTICATED", "GITHUB_FORBIDDEN_SCOPE", "GITHUB_REPO_NOT_INSTALLED", "GITHUB_SSO_REQUIRED", "GITHUB_INSTALLATION_SUSPENDED",
  "github_connection_required", "github_authorization_expired", "github_authorization_changed", "github_sso_required", "github_repository_unavailable", "github_issues_unavailable",
]);
const UNREADABLE = "GitHub connection can't read issues in this repository. Give it the Issues permission on GitHub, then try again.";
export const OWN_UNREADABLE = `Your ${UNREADABLE}`;
/** Zeros from before it had them. */
export const ISSUES_TOO_EARLY = "Zeros can't list issues here yet. Try again later.";

/** Zeros answers with fixed codes; its own text is never shown. */
export function issueError(error: unknown, copy: Readonly<Record<string, string>>): Error {
  const { message } = sourceError(error, { github_issue_unavailable: "This issue is no longer in this repository.", ...copy }, "Issues couldn't be loaded. Try again.");
  return new (ACCESS.has(sourceErrorCode(error)) ? GithubAccessError : Error)(message);
}

async function localRead<T>(read: Promise<T>): Promise<T> {
  try { return await read; } catch (error) {
    const code = isGitErrorShape(error) ? error.code : undefined, message = isGitErrorShape(error) || error instanceof Error ? error.message : String(error);
    throw new (ACCESS.has(code) ? GithubAccessError : Error)(code === "GITHUB_FORBIDDEN_SCOPE" ? OWN_UNREADABLE : message);
  }
}
export const LOCAL_ISSUES: IssueReads = {
  list: (originUrl, search) => localRead(ghIssueList({ originUrl, ...(search && { search }) })),
  read: (originUrl, number) => localRead(ghIssueGet({ originUrl, number })),
};

const CLOUD_ISSUE_COPY: Record<string, string> = {
  ...CLOUD_COPY,
  not_found: ISSUES_TOO_EARLY,
  github_connection_required: "Connect GitHub for Cloud in Settings → GitHub to list issues.",
  github_issues_unavailable: `Cloud's ${UNREADABLE}`,
};
const route = (organizationId: string, repository: string) => `/v1/cloud-v2/organizations/${organizationId}/github/repositories/${repository}/issues`;
export const readCloudIssues = (organizationId: string, repository: string, search: string): Promise<GithubIssueList> =>
  cloudAccountRequest(route(organizationId, repository) + (search && `?${new URLSearchParams({ search })}`), GithubIssueListSchema)
    .catch((error: unknown) => { throw issueError(error, CLOUD_ISSUE_COPY); });
export const readCloudIssue = (organizationId: string, repository: string, number: number): Promise<GithubIssue> =>
  cloudAccountRequest(`${route(organizationId, repository)}/${number}`, GithubIssueSchema)
    .catch((error: unknown) => { throw issueError(error, CLOUD_ISSUE_COPY); });
