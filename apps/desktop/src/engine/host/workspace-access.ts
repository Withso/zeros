import type { z } from "zod";
import type {
  RemoteAuthorityRefusal, RemotePerson, RemoteShareCandidates, RemoteWorkspaceAccess, RemoteWorkspaceAccessSummarySchema, RemoteWorkspaceReassignParamsSchema, RemoteWorkspaceShareParamsSchema,
} from "@zeros/protocol/remote-authority";
import type { RemoteCapability, RemotePrincipal, RemoteWorkspaceBinding } from "@zeros/protocol/remote-host";
import { decideLaunch, sharedWith, type HostLaunch, type LaunchDecision, type LaunchFacts, type WorkspaceSharing } from "./launch-decision";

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
export type HostWorkspaceSharing = WorkspaceSharing & { creator: { accountId: string; device: string | null }; nativeWorkspaceId?: string };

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
  /** Whether this person may run agents there by the list, whichever of their devices is here. Null: in a workspace that doesn't exist yet. */
  mayRunAgents?(accountId: string, repositoryId: string, binding: RemoteWorkspaceBinding | null): boolean;
  /** This device's person has these projects here now, by the list. Null on a personal machine, which has none. */
  projects?(controllerId: string): { projectId: string; revision: number; name: string }[] | null;
  /** An administrator's rule for work from agents elsewhere. It can only forbid. */
  elsewhere?: "allowed" | "disabled" | null;
  view?(controllerId: string, binding: RemoteWorkspaceBinding, capabilities: RemoteCapability[]): RemoteWorkspaceAccess;
  /** Null for anyone but the workspace's owner. */
  candidates?(controllerId: string, binding: RemoteWorkspaceBinding): RemoteShareCandidates | null;
  share?(controllerId: string, binding: RemoteWorkspaceBinding, change: z.infer<typeof RemoteWorkspaceShareParamsSchema>): RemoteAuthorityRefusal | null;
  reassign?(controllerId: string, binding: RemoteWorkspaceBinding, change: z.infer<typeof RemoteWorkspaceReassignParamsSchema>): RemoteAuthorityRefusal | null;
  /** Whether this device sees the workspace's new files, which Git doesn't track yet: its owner's always do. */
  seesNewFiles?(controllerId: string, binding: RemoteWorkspaceBinding): boolean;
  /** Both only for a workspace this device's person may see now. */
  accessRevision?(controllerId: string, binding: RemoteWorkspaceBinding): string;
  summary?(controllerId: string, binding: RemoteWorkspaceBinding): z.infer<typeof RemoteWorkspaceAccessSummarySchema>;
  administers?(controllerId: string): boolean;
  /** Whether anybody but this person can use this computer now. */
  others?(accountId: string): boolean;
  /** What this host knows of a person whose work runs here. */
  named?(accountId: string): RemotePerson;
  /** Its owner has as many workspaces in this project here as they may. */
  full?(binding: RemoteWorkspaceBinding): boolean;
  sharing(binding: RemoteWorkspaceBinding): HostWorkspaceSharing | undefined;
  /** What the launch decision needs beyond the grant, now. Null workspace: one that does not exist yet. */
  launchFacts(controllerId: string, sharing: HostWorkspaceSharing | null): Omit<LaunchFacts, "capabilities">;
}

export type HostAccess = { ok: true } | { ok: false; reason: "unknown-workspace" | Extract<LaunchDecision, { ok: false }>["reason"] | RemoteAuthorityRefusal };

/** What each of these lets a device start. */
const LAUNCHES: Partial<Record<RemoteCapability, HostLaunch>> = { "run-agent": "agent", terminal: "terminal" };
const refuse = (reason: Extract<HostAccess, { ok: false }>["reason"]): HostAccess => ({ ok: false, reason });

/** Whether this device's person may do this here now. The grant is checked beside it, by the caller. */
export function hostAccess(
  directory: HostAccessDirectory, principal: RemotePrincipal, repositoryId: string, capability: RemoteCapability,
  binding?: RemoteWorkspaceBinding,
): HostAccess {
  const refused = directory.refusal(principal.controllerId);
  if (refused) return refuse(refused);
  const { machine } = directory;
  const actor = directory.member(principal.controllerId, repositoryId);
  if (!machine?.id || !actor?.accountId || (machine.kind !== "personal" && !actor.projectId) || (machine.kind === "personal" ? machine.id !== actor.accountId : machine.kind !== "organization"))
    return refuse(binding ? "unknown-workspace" : "capability-not-granted");
  let sharing: HostWorkspaceSharing | null = null;
  if (binding) {
    sharing = directory.sharing(binding) ?? null;
    if (binding.repositoryId !== repositoryId || binding.hostId !== principal.hostId || binding.profileId !== principal.profileId ||
        !sharing?.owner || sharing.projectId !== actor.projectId || !actor.capabilities.includes("read") ||
        (!actor.otherWorkspaces && (sharing.creator.device !== principal.controllerId || sharing.creator.accountId !== actor.accountId)) ||
        (sharing.owner !== actor.accountId && !sharedWith(sharing, actor.accountId))) return refuse("unknown-workspace");
  }
  if (!actor.capabilities.includes(capability)) return refuse("capability-not-granted");
  const launch = LAUNCHES[capability];
  const decision = launch && decideLaunch(launch, { ...directory.launchFacts(principal.controllerId, sharing), capabilities: actor.capabilities });
  return decision && !decision.ok ? decision : { ok: true };
}
