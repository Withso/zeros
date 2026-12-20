import type { RemoteCapability, RemotePrincipal, RemoteWorkspaceBinding } from "@zeros/protocol/remote-host";

interface HostMember {
  accountId: string;
  epoch: number;
  projectId: string;
  otherWorkspaces: boolean;
  trustedMachine: boolean;
  capabilities: readonly RemoteCapability[];
}

type Sharing = { projectId: string; ownerId: string } & (
  | { visibility: "private" | "project" }
  | { visibility: "shared"; accounts: readonly string[] }
);

/**
 * Host-owned, profile-specific lookups. Never take these values from an operation.
 * Membership and policy changes advance the paired grant epoch before publication.
 * Creation accounts are immutable, even after removing the creating device.
 */
export interface HostAccessDirectory {
  machine: { kind: "personal" | "organization"; id: string };
  member(controllerId: string, repositoryId: string): HostMember | undefined;
  creatorAccount(controllerId: string): string | undefined;
  sharing(binding: RemoteWorkspaceBinding): Sharing | undefined;
}

export function permitsHostAccess(
  directory: HostAccessDirectory, principal: RemotePrincipal, repositoryId: string, capability: RemoteCapability,
  binding?: RemoteWorkspaceBinding, creator?: string,
): boolean {
  const actor = directory.member(principal.controllerId, repositoryId);
  if (!directory.machine.id || !actor?.accountId || !actor.projectId || actor.epoch !== principal.grantEpoch ||
      !actor.capabilities.includes(capability)) return false;
  // This engine port shares its OS user and Git metadata. An organization
  // membership alone can never enable it as an isolated execution backend.
  if (directory.machine.kind === "personal") {
    if (directory.machine.id !== actor.accountId) return false;
  } else if (directory.machine.kind !== "organization" || actor.trustedMachine !== true) return false;
  if (!binding) return true;
  if (binding.repositoryId !== repositoryId || binding.hostId !== principal.hostId || binding.profileId !== principal.profileId ||
      !creator) return false;
  const account = directory.creatorAccount(creator);
  if (!account || (!actor.otherWorkspaces && (creator !== principal.controllerId || account !== actor.accountId))) return false;
  const sharing = directory.sharing(binding);
  if (!sharing || !sharing.ownerId || sharing.projectId !== actor.projectId) return false;
  return sharing.ownerId === actor.accountId || sharing.visibility === "project" ||
    (sharing.visibility === "shared" && sharing.accounts.includes(actor.accountId));
}
