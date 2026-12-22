import type { z } from "zod";
import type { RemoteAuthorityRefusal, RemoteWorkspaceAccess, RemoteWorkspaceShareParamsSchema } from "@zeros/protocol/remote-authority";
import type { RemoteCapability, RemotePrincipal, RemoteWorkspaceBinding } from "@zeros/protocol/remote-host";
import { sharedWith, type WorkspaceSharing } from "./launch-decision";

export interface HostMember {
  git?: import("@zeros/protocol/remote-directory").RemoteDirectory["members"][number]["git"];
  accountId: string;
  /** Null on a personal machine, which has no projects. */
  projectId: string | null;
  otherWorkspaces: boolean;
  trustedMachine: boolean;
  capabilities: readonly RemoteCapability[];
}
/** Null `device`: assigned on the machine, for a workspace made before it was enrolled. */
export type HostWorkspaceSharing = WorkspaceSharing & { creator: { accountId: string; device: string | null } };

/**
 * Who may do what here now, on a host someone enrolled. Never take these
 * values from an operation. It only narrows a device's grant, and is asked
 * again at every check, so a change needs no new grant epoch.
 */
export interface HostAccessDirectory {
  /** Why this device gets no answer at all now. */
  refusal(controllerId: string): RemoteAuthorityRefusal | null;
  machine: { kind: "personal" | "organization"; id: string } | null;
  member(controllerId: string, repositoryId: string): HostMember | undefined;
  view?(controllerId: string, binding: RemoteWorkspaceBinding, capabilities: RemoteCapability[]): RemoteWorkspaceAccess;
  share?(controllerId: string, binding: RemoteWorkspaceBinding, change: z.infer<typeof RemoteWorkspaceShareParamsSchema>): RemoteAuthorityRefusal | null;
  sharing(binding: RemoteWorkspaceBinding): HostWorkspaceSharing | undefined;
}

/** What still starts a program as the host's own user. {@link decideLaunch} takes these over once launches ask it. */
const LAUNCHES: readonly RemoteCapability[] = ["run-agent", "terminal"];

export function permitsHostAccess(
  directory: HostAccessDirectory, principal: RemotePrincipal, repositoryId: string, capability: RemoteCapability,
  binding?: RemoteWorkspaceBinding,
): boolean {
  if (directory.refusal(principal.controllerId)) return false;
  const { machine } = directory;
  const actor = directory.member(principal.controllerId, repositoryId);
  if (!machine?.id || !actor?.accountId || (machine.kind !== "personal" && !actor.projectId) || !actor.capabilities.includes(capability)) return false;
  if (machine.kind === "personal" ? machine.id !== actor.accountId
    : machine.kind !== "organization" || (actor.trustedMachine !== true && LAUNCHES.includes(capability))) return false;
  if (!binding) return true;
  if (binding.repositoryId !== repositoryId || binding.hostId !== principal.hostId || binding.profileId !== principal.profileId) return false;
  const sharing = directory.sharing(binding);
  if (!sharing?.owner || sharing.projectId !== actor.projectId) return false;
  if (!actor.otherWorkspaces && (sharing.creator.device !== principal.controllerId || sharing.creator.accountId !== actor.accountId)) return false;
  return sharing.owner === actor.accountId || sharedWith(sharing, actor.accountId);
}
