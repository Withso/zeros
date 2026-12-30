import type { Project } from "../../state/projects-store";
import { cloudComputerV2BuildRequired, cloudComputerV2CheckFailed } from "../../features/settings/cloud-computer-v2-create-gate";
import { GIT_SETUP_MESSAGE, needsInitialCommit } from "../folder-git";
import { isNoRepositoryAccessReason } from "./cloud-project-access";

export function gitSetupNotice(
  placement: "local" | "cloud" | "remote",
  project: Pick<Project, "isGitRepository" | "hasCommits" | "originUrl"> | null,
): string | null {
  if (placement !== "local" || !project || project.isGitRepository === undefined) return null;
  return needsInitialCommit({
    isRepo: project.isGitRepository,
    hasCommits: project.hasCommits ?? true,
    originUrl: project.originUrl,
  }) ? GIT_SETUP_MESSAGE : null;
}

export const ADD_CLOUD_REPOSITORY_REASON = "Add a repository to your Cloud Computer.";
export const READY_COPY_BUILDING = "This project is still being built. New workspaces take a little longer until it is ready.";

export type CreateTrayAction = "cloud-computer-settings" | "manage-repositories" | "github-settings" | "sign-in" | "agent-settings";
export const SIGN_IN_FOR_CLOUD = "Sign in to create cloud workspaces.";
/** GitHub edge states of the selected repository's organization connection: one fix each. */
export const GITHUB_CONNECTION_STATES = {
  suspended: "The Zeros GitHub App is suspended for this repository's account. Unsuspend it in GitHub; workspaces clone directly meanwhile.",
  uninstalled: "The Zeros GitHub App was uninstalled for this repository's account. Install it again in GitHub; workspaces clone directly meanwhile.",
} as const;

/** The selected cloud agent has no connected login for the cloud owner, so its first message would be refused. */
export function connectCloudAgentMessage(agent: string, organization: string | null): string {
  return organization ? `Connect ${agent} for ${organization} to create a cloud workspace.` : `Connect ${agent} to create a cloud workspace.`;
}

export interface CreateTrayState {
  message: string;
  action: CreateTrayAction | null;
}

/** One line under the Create composer for the existing blocked and
 * informational states, with at most one action. Nothing new is invented:
 * every message is a reason the Create page already had. */
export function createTrayState(input: {
  notice: string | null;
  reason: string | null;
  checking: boolean;
  computerRequired: boolean;
  computerReason: string | null;
  canManageComputer: boolean;
  /** Ready copies: the selected repository's first copy is still being made. */
  readyCopyBuilding?: boolean;
  /** Two GitHub levels: the selected repository's connection state, when not healthy. */
  connectionState?: keyof typeof GITHUB_CONNECTION_STATES;
  /** Cloud: the selected agent is not connected for the cloud owner. Blocks Create. */
  missingAgent?: { agent: string; organization: string | null };
}): CreateTrayState | null {
  if (input.notice) return { message: input.notice, action: null };
  if (!input.reason && !input.checking && input.missingAgent)
    return { message: connectCloudAgentMessage(input.missingAgent.agent, input.missingAgent.organization), action: "agent-settings" };
  if (!input.reason && !input.checking && input.connectionState) return { message: GITHUB_CONNECTION_STATES[input.connectionState], action: "github-settings" };
  // Creating still works meanwhile; it just starts from a direct clone.
  if (!input.reason && !input.checking && input.readyCopyBuilding) return { message: READY_COPY_BUILDING, action: null };
  if (!input.reason || input.checking) return null;
  if (input.computerRequired) {
    const reason = input.computerReason;
    return {
      message: reason && reason !== cloudComputerV2BuildRequired ? reason
        : `${cloudComputerV2BuildRequired}${input.canManageComputer ? "." : ". Ask an organization admin to build it."}`,
      action: input.canManageComputer ? "cloud-computer-settings" : null,
    };
  }
  // Its copy points to Settings, so the line carries the way there.
  if (input.reason === cloudComputerV2CheckFailed)
    return { message: input.reason, action: "cloud-computer-settings" };
  if (input.reason === ADD_CLOUD_REPOSITORY_REASON)
    return { message: input.reason, action: "manage-repositories" };
  if (input.reason === SIGN_IN_FOR_CLOUD)
    return { message: input.reason, action: "sign-in" };
  if (isNoRepositoryAccessReason(input.reason))
    return { message: input.reason, action: "github-settings" };
  return { message: input.reason, action: null };
}
