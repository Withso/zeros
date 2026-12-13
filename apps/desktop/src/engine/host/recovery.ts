import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import { assertHostWorkspacePath, hostWorkspacesRoot } from "../git/host-git-environment";
import { getWorkspaceById, getWorkspaceMeta, listWorkspaceLifecycles, type WorkspaceLifecycleJournal } from "../git/state";
import { HOST_OPERATION_META_KEY, recoverWorkspaceLifecycleEntry } from "../git/worktree";
import type { HostCreationReservation } from "./adapter";

export class HostRecoveryError extends Error {
  readonly code = "HOST_RECOVERY_REFUSED";
}

export interface HostRecoveryStores {
  hostId: string;
  profileId: string;
  /** This profile's creates that reserved a remote id and were never bound. */
  reservations: { unboundReservations(hostId: string, profileId: string): HostCreationReservation[] };
  /** The approved repository's folder, verified against its recorded checkout; throws or returns null otherwise. */
  repositories: { root(repositoryId: string): string | null };
}

export interface HostRecoveryResult {
  /** Verified host creates the engine rolled forward or back. */
  recovered: number;
  /** Verified host creates whose recovery did not complete; their journal stays for the next start. */
  failed: number;
  /** Entries left exactly as they were: not a host create, or not provably this host's own. */
  untouched: number;
}

const FIXTURE_AGENT = "fixture";

/** The phases a host create writes, in order; any other phase is not a host create. */
const HOST_CREATE_PHASES: ReadonlySet<string> = new Set(["prepared", "branch-created", "worktree-created", "work-applied"]);
/** The only payload a host create journals: automation off, so no seeding, no provisioning, no optimistic chat. */
const HOST_CREATE_PAYLOAD_KEYS: ReadonlySet<string> = new Set(["copyPaths", "symlinkPaths", "seedFiles"]);

/** True only for the exact journal shape a host create (automation off) writes. */
function hostCreateShape(entry: WorkspaceLifecycleJournal): boolean {
  if (!HOST_CREATE_PHASES.has(entry.phase)) return false;
  const payload = entry.payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
  if (Object.keys(payload).some(key => !HOST_CREATE_PAYLOAD_KEYS.has(key))) return false;
  if (payload.seedFiles !== false) return false;
  const empty = (value: unknown) => value === undefined || (Array.isArray(value) && value.length === 0);
  return empty(payload.copyPaths) && empty(payload.symlinkPaths);
}

/**
 * Startup recovery for a host profile. Unlike desktop recovery it never runs
 * archive, restore or delete recovery, and it never touches a journal entry it
 * cannot prove is one of this profile's own interrupted creates: the entry's
 * reservation, its operation marker, its approved repository's identity and
 * its checkout's containment inside the profile are all verified before the
 * engine is allowed to change anything. An unreadable journal refuses
 * startup rather than reading as "nothing to recover".
 */
export async function recoverHostWorkspaceCreates(stores: HostRecoveryStores): Promise<HostRecoveryResult> {
  let entries: WorkspaceLifecycleJournal[];
  try {
    entries = listWorkspaceLifecycles();
  } catch (error) {
    throw new HostRecoveryError(
      `The host could not read its workspace lifecycle journal, so it will not start (${(error as Error).message}).`,
    );
  }
  const reservations = new Map(
    stores.reservations.unboundReservations(stores.hostId, stores.profileId)
      .map(reservation => [reservation.nativeWorkspaceId, reservation]),
  );
  const result: HostRecoveryResult = { recovered: 0, failed: 0, untouched: 0 };
  for (const entry of entries) {
    const reservation = reservations.get(entry.workspaceId);
    const row = reservation ? verifiedCreate(entry, reservation, stores) : null;
    if (!row) {
      result.untouched += 1;
      continue;
    }
    try {
      await recoverWorkspaceLifecycleEntry(entry, row);
      result.recovered += 1;
    } catch {
      result.failed += 1;
    }
  }
  return result;
}

type Row = NonNullable<ReturnType<typeof getWorkspaceById>>;

/** The workspace row, when every proof holds; null leaves the entry untouched. Nothing here writes. */
function verifiedCreate(entry: WorkspaceLifecycleJournal, reservation: HostCreationReservation, stores: HostRecoveryStores): Row | null {
  try {
    if (entry.operation !== "create" || reservation.nativeWorkspaceId !== entry.workspaceId) return null;
    if (!hostCreateShape(entry)) return null;
    const row = getWorkspaceById(entry.workspaceId);
    if (!row || row.id !== entry.workspaceId) return null;
    if (!sameOperation(getWorkspaceMeta(row.id, HOST_OPERATION_META_KEY), reservation)) return null;
    const root = stores.repositories.root(reservation.repositoryId);
    if (!root || row.repoRoot !== root) return null;
    if (row.agentId !== FIXTURE_AGENT || (row.placement ?? "local") !== "local" || (row.organizationId ?? null) !== null) return null;

    const target = entry.targetPath ?? entry.sourcePath;
    const branch = entry.targetBranch ?? entry.sourceBranch;
    if (target !== row.path || branch !== row.branch) return null;
    if (!hostWorkspacesRoot() || !path.isAbsolute(target) || path.resolve(target) !== target) return null;
    assertHostWorkspacePath(target);
    // The checkout may not exist yet (the create stopped before Git made it),
    // but if anything is there it must be a real folder at exactly this path.
    const checkout = lstatSync(target, { throwIfNoEntry: false });
    if (checkout && (checkout.isSymbolicLink() || !checkout.isDirectory() || realpathSync(target) !== target)) return null;
    return row;
  } catch {
    return null;
  }
}

function sameOperation(marker: string | null, reservation: HostCreationReservation): boolean {
  if (!marker) return false;
  try {
    const parsed = JSON.parse(marker) as { operationId?: unknown; workspaceId?: unknown };
    return parsed.operationId === reservation.operationId && parsed.workspaceId === reservation.workspaceId;
  } catch {
    return false;
  }
}
