import type { RemoteGrant } from "@zeros/protocol/remote-host";
import type { HostControllers, IssuedController } from "./controllers";
import type { HostPairings, PairingApproval, PairingView } from "./pairing";
import type { HostRepositories, RepositoryState } from "./repositories";

/**
 * The host administrator's API: grants, controller credentials and repository
 * approval. The controller socket carries no frame that reaches it. Other
 * processes of the same user reach only status, grant listing and revocation,
 * through the owner-only admin channel (admin-channel.ts).
 */
export interface HostAdmin {
  issueController(input: { repositories: RemoteGrant["repositories"]; expiresAt?: number }): IssuedController;
  regrantController(controllerId: string, input: { repositories: RemoteGrant["repositories"]; expiresAt?: number }): RemoteGrant;
  /** Takes effect at once: the epoch moves on and the controller's connections close. */
  revokeController(controllerId: string): RemoteGrant | undefined;
  listControllers(): RemoteGrant[];
  approveRepository(repositoryId: string, root: string): string;
  retireRepository(repositoryId: string): boolean;
  /** The owner confirms a repository that needs reapproval is still the approved checkout (see HostRepositories.confirm). */
  confirmRepository(repositoryId: string): boolean;
  listRepositories(): Array<{ repositoryId: string; root: string; retired: boolean; state: RepositoryState }>;
  /** Pairings waiting for the owner; empty when device admission is off. */
  pendingPairings(): PairingView[];
  /** Effective only for a confirmed pairing; registration and the first grant commit together. */
  approvePairing(pairingId: string, input: { repositories: RemoteGrant["repositories"]; expiresAt?: number }): PairingApproval;
  refusePairing(pairingId: string): boolean;
}

export function createHostAdmin(stores: {
  controllers: Pick<HostControllers, "issue" | "regrant" | "revoke" | "list">;
  repositories: Pick<HostRepositories, "approve" | "retire" | "confirm" | "list">;
  pairings?: Pick<HostPairings, "pending" | "approve" | "refuse"> | null;
}): HostAdmin {
  const { controllers, repositories, pairings } = stores;
  return Object.freeze({
    issueController: input => controllers.issue(input),
    regrantController: (controllerId, input) => controllers.regrant(controllerId, input),
    revokeController: controllerId => controllers.revoke(controllerId),
    listControllers: () => controllers.list(),
    approveRepository: (repositoryId, root) => repositories.approve(repositoryId, root),
    retireRepository: repositoryId => repositories.retire(repositoryId),
    confirmRepository: repositoryId => repositories.confirm(repositoryId),
    listRepositories: () => repositories.list(),
    pendingPairings: () => pairings?.pending() ?? [],
    approvePairing: (pairingId, input) => pairings ? pairings.approve(pairingId, input) : { ok: false, reason: "unknown" },
    refusePairing: pairingId => pairings?.refuse(pairingId) ?? false,
  } satisfies HostAdmin);
}
