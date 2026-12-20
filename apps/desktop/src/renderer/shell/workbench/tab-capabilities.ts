import { isRemoteDestinationValue } from "@zeros/protocol/remote-host";
import type { Project } from "../../state/projects-store";
import { githubReviewAvailable } from "../../platform/bridge/code-review-availability";
import { isCloudWorkspace } from "../../platform/bridge/cloud-workspace-key";
import { isGithubDotComRemote } from "../pr/github-url";
import type { WorkbenchTab } from "./tab-model";
import { visibleWorkbenchTabs } from "./terminal-tabs";

/** Older cloud APIs keep Review unavailable until they advertise the service. */
export function isWorkspaceReviewAvailable(
  project: (Pick<Project, "isGitRepository" | "originUrl"> & { repoRoot?: string }) | null,
  remoteUrl = project?.originUrl,
): boolean {
  return (
    project?.isGitRepository !== false &&
    githubReviewAvailable({ cwd: project?.repoRoot }) &&
    isGithubDotComRemote(remoteUrl)
  );
}

/** Filter presentation only: keep persisted tab identities and Review choices
 * so they survive repository switches and later Git/GitHub setup. */
export function availableWorkspaceTabs(
  tabs: WorkbenchTab[],
  project: (Pick<Project, "isGitRepository" | "originUrl"> & { repoRoot?: string }) | null,
  remoteUrl = project?.originUrl,
  cloudPreview = false,
): WorkbenchTab[] {
  const reviewAvailable = isWorkspaceReviewAvailable(project, remoteUrl);
  const designAvailable = !isRemoteDestinationValue(project?.repoRoot) &&
    (!isCloudWorkspace(project?.repoRoot) || cloudPreview);
  return visibleWorkbenchTabs(tabs).filter(
    (tab) => (tab.type !== "review" || reviewAvailable) && (tab.type !== "design" || designAvailable),
  );
}
