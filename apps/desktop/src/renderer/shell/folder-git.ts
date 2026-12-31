import type { InspectFolderResult } from "../platform/git";

export const GIT_SETUP_MESSAGE = "Create sets up Git in this folder and commits its files.";

export function needsInitialCommit(folder: Pick<InspectFolderResult, "isRepo" | "hasCommits" | "originUrl">): boolean {
  return !folder.isRepo || (!folder.hasCommits && !folder.originUrl);
}
