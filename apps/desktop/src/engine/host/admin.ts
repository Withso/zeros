import type { AddingNow } from "./adding";
import type { PersonalProjectChoice, PersonalProjectView } from "./personal-projects";
import type { RemoteGrant, RemotePreparation } from "@zeros/protocol/remote-host";
import type { DeviceApproval, HostControllers, IssuedController, ListedController } from "./controllers";
import type { AttachDesktopInput, AttachDesktopResult, DesktopAttachment, DesktopStanding } from "./desktop-attachment";
import type { HostEnrollments } from "./enrollment";
import type { HostPairings, PairingApproval, PairingView } from "./pairing";
import type { HostRelayAdmission } from "./relay-admission";
import type { HostRepositories, RepositoryState } from "./repositories";
import type { HostRepositoryPreparations } from "./repository-preparation";
import type { HostWorkspaceAdmin } from "./workspace-removal";

/**
 * The host administrator's API: grants, controller credentials, repository
 * approval and workspace retirement and removal. The controller socket carries
 * no frame that reaches it. Other processes of the same user reach it through
 * the owner-only admin channel (admin-channel.ts), which carries no request to
 * issue or regrant a controller.
 */
export interface HostAdmin {
  issueController(input: { repositories: RemoteGrant["repositories"]; expiresAt?: number }): IssuedController;
  regrantController(controllerId: string, input: { repositories: RemoteGrant["repositories"]; expiresAt?: number }): RemoteGrant;
  /** Takes effect at once: the epoch moves on and the controller's connections close. */
  revokeController(controllerId: string): RemoteGrant | undefined;
  listControllers(): ListedController[];
  personalProjects?(controllerId: string, choice?: PersonalProjectChoice): PersonalProjectView;
  approveRepository(repositoryId: string, root: string, github?: string): string;
  confirmGithub(repositoryId: string, project: string): void;
  suggestedGithub(repositoryId: string): string | null;
  retireRepository(repositoryId: string): boolean;
  listRepositories(): Array<{ repositoryId: string; root: string; retired: boolean; state: RepositoryState }>;
  cloneKey?(file?: string | null): boolean;
  /** Where repositories a controller brings go. No controller may bring one while `folder` is null or not usable. */
  preparationFolder(): { folder: string | null; usable: boolean };
  setPreparationFolder(folder: string | null): { folder: string | null; usable: boolean };
  allowPreparation(controllerId: string, preparation: RemotePreparation): RemoteGrant;
  /** Ends the access it gave with it. A controller left with nothing is revoked. */
  withdrawPreparation(controllerId: string): RemoteGrant | undefined;
  /** This computer's half of a full terminal for one device (full-terminal.ts). */
  setFullTerminal(controllerId: string, allowed: boolean): void;
  setUntrackedFiles(controllerId: string, allowed: boolean): void;
  /** Pairings waiting for the owner; empty when device admission is off. */
  pendingPairings(): PairingView[];
  /** Effective only for a confirmed pairing; registration and the first grant commit together. */
  approvePairing(pairingId: string, input: DeviceApproval): PairingApproval;
  refusePairing(pairingId: string): boolean;
  /** What this host records of its enrollment. Who its people are comes from the control plane. */
  enrollment?: Pick<HostEnrollments, "show" | "place" | "editable" | "owners" | "assign">;
  /** Absent when device admission is off. */
  desktop?: { owns?(account: string, controllerId: string): boolean; standing(account: string): DesktopStanding; attach(input: AttachDesktopInput): AttachDesktopResult };
  /** Absent when the host's engine cannot remove checkouts. */
  workspaces?: Pick<HostWorkspaceAdmin, "list" | "retire" | "remove">;
  /** A Relay host's pairing, the same steps its terminal takes. Absent on other hosts. */
  relay?: RelayPairingAdmin;
}

export type RelayOffer = NonNullable<ReturnType<HostRelayAdmission["review"]>>;

export interface RelayPairingAdmin {
  /**
   * An invitation for one device, valid for 10 minutes. A `reentry` one admits
   * only a device this host already knows, with its existing grant.
   */
  invite(mode: "pair" | "reentry"): Promise<unknown>;
  inviting(invitationId: string): boolean;
  /** Setup waits for a device of this computer's owner that asks through Zeros. Null or left out: it can't be added this way. */
  listen?(): AddingNow | null;
  review(): RelayOffer | undefined;
  /** Only for the device waiting with a confirmed request. A code that does not match refuses it, as at the terminal. */
  approve(pairingId: string, code: string, input: DeviceApproval):
    { controllerId: string; grantEpoch: number } | "not-confirmed" | "refused" | "outdated-controller";
  refuse(invitationId: string): void;
}

export function createHostAdmin(stores: {
  controllers: Pick<HostControllers, "issue" | "regrant" | "revoke" | "list" | "allowPreparation" | "withdrawPreparation" | "setFullTerminal" | "setUntrackedFiles"> & Partial<Pick<HostControllers, "personalProjects">>;
  repositories: Pick<HostRepositories, "approve" | "retire" | "list" | "confirmGithub" | "suggestedGithub"> & { preparations: Pick<HostRepositoryPreparations, "chosen" | "setFolder"> & Partial<Pick<HostRepositoryPreparations, "cloneKey">> };
  pairings?: Pick<HostPairings, "pending" | "approve" | "refuse"> | null;
  workspaces?: HostWorkspaceAdmin | null;
  attachment?: Pick<DesktopAttachment, "standing" | "attach"> & Partial<Pick<DesktopAttachment, "owns">> | null;
  enrollment?: Pick<HostEnrollments, "show" | "place" | "editable" | "owners" | "assign">;
}): HostAdmin {
  const { controllers, repositories, pairings, workspaces, attachment, enrollment } = stores;
  const { preparations } = repositories;
  return Object.freeze({
    issueController: input => controllers.issue(input),
    regrantController: (controllerId, input) => controllers.regrant(controllerId, input),
    revokeController: controllerId => controllers.revoke(controllerId),
    listControllers: () => controllers.list(true),
    personalProjects: controllers.personalProjects?.bind(controllers),
    approveRepository: (repositoryId, root, github) => repositories.approve(repositoryId, root, undefined, github),
    confirmGithub: (repositoryId, project) => repositories.confirmGithub(repositoryId, project),
    suggestedGithub: repositoryId => repositories.suggestedGithub(repositoryId),
    retireRepository: repositoryId => repositories.retire(repositoryId),
    listRepositories: () => repositories.list(),
    cloneKey: preparations.cloneKey?.bind(preparations),
    preparationFolder: () => preparations.chosen(),
    setPreparationFolder: folder => {
      preparations.setFolder(folder);
      return preparations.chosen();
    },
    allowPreparation: (controllerId, preparation) => controllers.allowPreparation(controllerId, preparation),
    withdrawPreparation: controllerId => controllers.withdrawPreparation(controllerId),
    setFullTerminal: (controllerId, allowed) => controllers.setFullTerminal(controllerId, allowed),
    setUntrackedFiles: (controllerId, allowed) => controllers.setUntrackedFiles(controllerId, allowed),
    pendingPairings: () => pairings?.pending() ?? [],
    approvePairing: (pairingId, input) => pairings ? pairings.approve(pairingId, input) : { ok: false, reason: "unknown" },
    refusePairing: pairingId => pairings?.refuse(pairingId) ?? false,
    ...(enrollment ? { enrollment } : {}),
    ...(attachment ? { desktop: attachment } : {}),
    ...(workspaces ? { workspaces } : {}),
  } satisfies HostAdmin);
}
