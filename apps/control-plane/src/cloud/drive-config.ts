import type { CloudV2Workspace } from "./store.js";

export const DRIVE_FEATURE = "drive-v1";

// Both config paths use the current workspace binding. The ticket endpoint
// independently checks the execution mode and project under row locks.
export function driveConfig(workspace: CloudV2Workspace, enabled: boolean) {
  if (!enabled || workspace.botParent || !workspace.projectId) return {};
  return {
    drive: {
      project: workspace.projectId,
      private: !!workspace.privateOwnerUserId && workspace.privateOwnerUserId === workspace.creatorUserId,
    },
  };
}
