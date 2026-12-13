import type { RemoteGrant } from "@zeros/protocol/remote-host";
import type { HostControllers, IssuedController } from "./controllers";
import type { HostRepositories } from "./repositories";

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
  listRepositories(): Array<{ repositoryId: string; root: string; retired: boolean }>;
}

export function createHostAdmin(stores: {
  controllers: Pick<HostControllers, "issue" | "regrant" | "revoke" | "list">;
  repositories: Pick<HostRepositories, "approve" | "retire" | "list">;
}): HostAdmin {
  const { controllers, repositories } = stores;
  return Object.freeze({
    issueController: input => controllers.issue(input),
    regrantController: (controllerId, input) => controllers.regrant(controllerId, input),
    revokeController: controllerId => controllers.revoke(controllerId),
    listControllers: () => controllers.list(),
    approveRepository: (repositoryId, root) => repositories.approve(repositoryId, root),
    retireRepository: repositoryId => repositories.retire(repositoryId),
    listRepositories: () => repositories.list(),
  } satisfies HostAdmin);
}
