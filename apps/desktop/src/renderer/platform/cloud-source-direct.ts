// A cloud create's source picker reads the repository's branches and open pull requests on this Mac, as the
// organization's cloud GitHub connection account (Electron main, with this Mac's GitHub App credential for that
// account). The Local engine's GitHub method is a different connection and is never used for cloud.

import { isElectron, nativeInvoke } from "./runtime";

export type CloudSourceBranch = { name: string; isDefault: boolean };
export type CloudSourcePr = { number: number; title: string; url: string; isDraft: boolean; headBranch: string;
  baseBranch: string; headRepository: string | null };

export const CLOUD_SOURCE_UNAVAILABLE =
  "Connect the GitHub App on this Mac with the same GitHub account as Cloud to list branches and pull requests.";

function read<T>(organizationId: string, repository: string, kind: "branches" | "prs"): Promise<T> {
  if (!isElectron()) return Promise.reject(new Error(CLOUD_SOURCE_UNAVAILABLE));
  return nativeInvoke<T | { declined: true }>("cloud_source_read", { organizationId, repository, kind }).then(reply => {
    if (!Array.isArray(reply)) throw new Error(CLOUD_SOURCE_UNAVAILABLE);
    return reply as T;
  });
}

export const readCloudSourceBranches = (organizationId: string, repository: string) =>
  read<CloudSourceBranch[]>(organizationId, repository, "branches");
export const readCloudSourcePrs = (organizationId: string, repository: string) =>
  read<CloudSourcePr[]>(organizationId, repository, "prs");
