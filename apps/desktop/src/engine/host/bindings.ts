import type Database from "better-sqlite3";
import { RemoteWorkspaceBindingSchema, type RemoteWorkspaceBinding } from "@zeros/protocol/remote-host";
import { withImmediate } from "./host-db";

export class WorkspaceBindingConflictError extends Error {
  readonly code = "WORKSPACE_BINDING_CONFLICT";
}

type BindingRow = {
  workspace_id: string;
  host_id: string;
  profile_id: string;
  repository_id: string;
  native_workspace_id: string;
  generation: number;
};

const bindingOf = (row: BindingRow): RemoteWorkspaceBinding | undefined => {
  const parsed = RemoteWorkspaceBindingSchema.safeParse({
    workspaceId: row.workspace_id,
    hostId: row.host_id,
    profileId: row.profile_id,
    repositoryId: row.repository_id,
    nativeWorkspaceId: row.native_workspace_id,
    generation: row.generation,
  });
  return parsed.success ? parsed.data : undefined;
};

const isUniqueViolation = (error: unknown) =>
  error instanceof Error &&
  /UNIQUE constraint failed|binding cannot be replaced|another binding's worktree|reservation cannot be replaced/.test(error.message);

/** A remote workspace id held for one creation before its native workspace exists. */
export interface WorkspaceReservation {
  operationId: string;
  workspaceId: string;
  hostId: string;
  profileId: string;
  repositoryId: string;
  nativeWorkspaceId: string;
  /** When the host recorded it, before the engine created anything. */
  reservedAt: number;
}

type ReservationRow = {
  operation_id: string;
  workspace_id: string;
  host_id: string;
  profile_id: string;
  repository_id: string;
  native_workspace_id: string;
  reserved_at: number;
  abandoned_at: number | null;
};

/** The recorded removal of a retired workspace's checkout. `branchRemoved` is known once it finished. */
export interface WorkspaceRemoval {
  state: "removing" | "removed";
  deleteBranch: boolean;
  discardChanges: boolean;
  branchRemoved: boolean | null;
}

type RemovalRow = {
  workspace_id: string;
  state: "removing" | "removed";
  branch: "keep" | "delete";
  discard: 0 | 1;
  branch_removed: 0 | 1 | null;
};

const reservationOf = (row: ReservationRow): WorkspaceReservation => ({
  operationId: row.operation_id,
  workspaceId: row.workspace_id,
  hostId: row.host_id,
  profileId: row.profile_id,
  repositoryId: row.repository_id,
  nativeWorkspaceId: row.native_workspace_id,
  reservedAt: row.reserved_at,
});

/**
 * The host's only source of native workspace identity for a remote workspace
 * UUID. A native workspace is bound to at most one UUID, and pointing a UUID
 * somewhere else always bumps its generation, so receipts and prompts taken
 * under the old mapping no longer match it.
 */
export class HostWorkspaceBindings {
  /** `everybody`: also the device that made the workspace, which otherwise knows it from its own answer. */
  onChange?: (workspaceId: string, everybody?: true) => void;
  /** Native ids of workspaces that are archived, or on their way there or back. */
  private readonly away = new Map<string, "archived" | "returning">();

  /** `reserved` runs in the reservation's own transaction: if it throws, nothing is held and nothing is created. */
  constructor(private readonly db: Database.Database, private readonly now: () => number = Date.now,
    private readonly reserved: (reservation: Pick<WorkspaceReservation, "operationId" | "workspaceId" | "repositoryId">) => void = () => undefined) {}

  /** A reservation and its immutable receipt survive restart. Never inherit a creator on rebind. */
  creator(binding: RemoteWorkspaceBinding): string | undefined {
    if (binding.generation !== 1) return undefined;
    const row = this.db.prepare(`
      SELECT r.controller_id FROM remote_workspace_reservations w
      JOIN remote_receipts r ON r.operation_id = w.operation_id AND r.host_id = w.host_id
        AND r.profile_id = w.profile_id AND r.repository_id = w.repository_id AND r.target_kind = 'repository'
      WHERE w.workspace_id = ? AND w.host_id = ? AND w.profile_id = ? AND w.repository_id = ?
        AND w.native_workspace_id = ? AND w.abandoned_at IS NULL
    `).get(binding.workspaceId, binding.hostId, binding.profileId, binding.repositoryId,
      binding.nativeWorkspaceId) as { controller_id: string } | undefined;
    return row?.controller_id;
  }

  create(binding: Omit<RemoteWorkspaceBinding, "generation">): RemoteWorkspaceBinding {
    const next = RemoteWorkspaceBindingSchema.parse({ ...binding, generation: 1 });
    try {
      withImmediate(this.db, () => {
        const at = this.now();
        this.db.prepare(`
          INSERT INTO remote_workspace_bindings (workspace_id, host_id, profile_id, repository_id, native_workspace_id, generation, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, 1, ?, ?)
        `).run(next.workspaceId, next.hostId, next.profileId, next.repositoryId, next.nativeWorkspaceId, at, at);
      });
    } catch (error) {
      if (isUniqueViolation(error)) throw new WorkspaceBindingConflictError("That remote workspace or native workspace is already bound.");
      throw error;
    }
    this.onChange?.(next.workspaceId);
    return next;
  }

  /** Holds the remote id and the native id for a creation before anything is
   * created, so a crash in between is recoverable from the engine's journal. */
  reserve(reservation: Omit<WorkspaceReservation, "reservedAt">): WorkspaceReservation {
    const { operationId, ...rest } = reservation;
    const binding = RemoteWorkspaceBindingSchema.parse({ ...rest, generation: 1 });
    const reservedAt = this.now();
    try {
      withImmediate(this.db, () => {
        this.db.prepare(`
          INSERT INTO remote_workspace_reservations
            (operation_id, workspace_id, host_id, profile_id, repository_id, native_workspace_id, reserved_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(operationId, binding.workspaceId, binding.hostId, binding.profileId,
          binding.repositoryId, binding.nativeWorkspaceId, reservedAt);
        this.reserved({ operationId, workspaceId: binding.workspaceId, repositoryId: binding.repositoryId });
      });
    } catch (error) {
      if (isUniqueViolation(error)) throw new WorkspaceBindingConflictError("That creation, remote workspace or native workspace is already reserved.");
      throw error;
    }
    return { ...reservation, reservedAt };
  }

  /** Binds a reservation's remote id to its native workspace, exactly as reserved. */
  bindReservation(operationId: string): RemoteWorkspaceBinding {
    const row = this.db.prepare("SELECT * FROM remote_workspace_reservations WHERE operation_id = ?").get(operationId) as ReservationRow | undefined;
    if (!row || row.abandoned_at !== null) throw new WorkspaceBindingConflictError("That creation has no open reservation.");
    const reservation = reservationOf(row);
    return this.create({
      workspaceId: reservation.workspaceId, hostId: reservation.hostId, profileId: reservation.profileId,
      repositoryId: reservation.repositoryId, nativeWorkspaceId: reservation.nativeWorkspaceId,
    });
  }

  /** Reservations whose creation never reached a binding and was not abandoned. */
  unboundReservations(hostId: string, profileId: string): WorkspaceReservation[] {
    return (this.db.prepare(`
      SELECT r.* FROM remote_workspace_reservations r
      LEFT JOIN remote_workspace_bindings b ON b.workspace_id = r.workspace_id
      WHERE b.workspace_id IS NULL AND r.abandoned_at IS NULL AND r.host_id = ? AND r.profile_id = ?
      ORDER BY r.reserved_at, r.operation_id
    `).all(hostId, profileId) as ReservationRow[]).map(reservationOf);
  }

  /** The creation left no workspace: its remote id is never bound. */
  abandonReservation(operationId: string): boolean {
    return withImmediate(this.db, () => this.db.prepare(
      "UPDATE remote_workspace_reservations SET abandoned_at = ? WHERE operation_id = ? AND abandoned_at IS NULL",
    ).run(this.now(), operationId).changes > 0);
  }

  /** Preserve both IDs and the reservation so recovery cannot recreate or rebind the workspace. */
  retire(expected: RemoteWorkspaceBinding): boolean {
    const b = RemoteWorkspaceBindingSchema.parse(expected);
    const retired = withImmediate(this.db, () => this.db.prepare(`
      INSERT INTO remote_workspace_retirements (workspace_id, retired_at)
      SELECT b.workspace_id, ? FROM remote_workspace_bindings b
      WHERE b.workspace_id = ? AND b.generation = ? AND b.host_id = ? AND b.profile_id = ?
        AND b.repository_id = ? AND b.native_workspace_id = ?
        AND NOT EXISTS (SELECT 1 FROM remote_workspace_retirements r WHERE r.workspace_id = b.workspace_id)
    `).run(this.now(), b.workspaceId, b.generation, b.hostId, b.profileId, b.repositoryId, b.nativeWorkspaceId).changes === 1);
    if (retired) this.onChange?.(b.workspaceId);
    return retired;
  }

  /** The owner's view only, never a controller's. Never include native identifiers or transcript content. */
  inventory(hostId: string, profileId: string) {
    const rows = this.db.prepare(`
      SELECT b.*, r.retired_at, m.state AS removal FROM remote_workspace_bindings b
      LEFT JOIN remote_workspace_retirements r ON b.workspace_id = r.workspace_id
      LEFT JOIN remote_workspace_removals m ON b.workspace_id = m.workspace_id
      WHERE b.host_id = ? AND b.profile_id = ? ORDER BY b.workspace_id
    `).all(hostId, profileId) as Array<BindingRow & { retired_at: number | null; removal: "removing" | "removed" | null }>;
    return rows.map(row => {
      const binding = bindingOf(row);
      if (!binding) throw new WorkspaceBindingConflictError("Invalid workspace binding.");
      const { workspaceId, repositoryId, generation } = binding;
      return {
        workspaceId, repositoryId, generation, retired: row.retired_at !== null,
        removal: row.removal === "removed" ? "complete" as const : row.removal === "removing" ? "pending" as const : null,
      };
    });
  }

  /** The exact retired binding, for owner administration only. Active and unreadable rows read as absent. */
  retired(workspaceId: string): RemoteWorkspaceBinding | undefined {
    const row = this.db.prepare(`
      SELECT b.* FROM remote_workspace_bindings b
      JOIN remote_workspace_retirements r ON r.workspace_id = b.workspace_id WHERE b.workspace_id = ?
    `).get(workspaceId) as BindingRow | undefined;
    return row ? bindingOf(row) : undefined;
  }

  removal(workspaceId: string): WorkspaceRemoval | undefined {
    const row = this.db.prepare("SELECT * FROM remote_workspace_removals WHERE workspace_id = ?").get(workspaceId) as RemovalRow | undefined;
    return row && {
      state: row.state, deleteBranch: row.branch === "delete", discardChanges: row.discard === 1,
      branchRemoved: row.branch_removed === null ? null : row.branch_removed === 1,
    };
  }

  /** Records the intent before anything on disk changes. Refuses a binding that is not exactly this retired one. */
  beginRemoval(expected: RemoteWorkspaceBinding, options: { deleteBranch: boolean; discardChanges: boolean }): boolean {
    const b = RemoteWorkspaceBindingSchema.parse(expected);
    return withImmediate(this.db, () => this.db.prepare(`
      INSERT INTO remote_workspace_removals (workspace_id, state, branch, discard, started_at)
      SELECT b.workspace_id, 'removing', ?, ?, ? FROM remote_workspace_bindings b
      JOIN remote_workspace_retirements r ON r.workspace_id = b.workspace_id
      WHERE b.workspace_id = ? AND b.generation = ? AND b.host_id = ? AND b.profile_id = ?
        AND b.repository_id = ? AND b.native_workspace_id = ?
        AND NOT EXISTS (SELECT 1 FROM remote_workspace_removals m WHERE m.workspace_id = b.workspace_id)
    `).run(options.deleteBranch ? "delete" : "keep", options.discardChanges ? 1 : 0, this.now(),
      b.workspaceId, b.generation, b.hostId, b.profileId, b.repositoryId, b.nativeWorkspaceId).changes === 1);
  }

  /** Null records that the branch outcome is unknown, after an interrupted run already deleted the workspace. */
  finishRemoval(workspaceId: string, branchRemoved: boolean | null): boolean {
    const removed = withImmediate(this.db, () => this.db.prepare(`
      UPDATE remote_workspace_removals SET state = 'removed', branch_removed = ?, finished_at = ?
      WHERE workspace_id = ? AND state = 'removing'
    `).run(branchRemoved === null ? null : branchRemoved ? 1 : 0, this.now(), workspaceId).changes === 1);
    if (removed) this.onChange?.(workspaceId);
    return removed;
  }

  /** What archiving takes from everybody at once: `get` and `list` have the workspace only while it isn't away. */
  setAway(binding: RemoteWorkspaceBinding, state: "archived" | "returning" | null): void {
    const { nativeWorkspaceId: native, workspaceId } = binding, was = this.away.has(native);
    if (state) this.away.set(native, state);
    else this.away.delete(native);
    if (was !== (state !== null)) this.onChange?.(workspaceId, true);
  }

  /** It counts for nobody's limit. One on its way back counts already. */
  archived(nativeWorkspaceId: string): boolean { return this.away.get(nativeWorkspaceId) === "archived"; }

  /** Unreadable rows read as absent, which the acceptance boundary refuses. */
  get(workspaceId: string): RemoteWorkspaceBinding | undefined {
    const binding = this.known(workspaceId);
    return binding && this.away.has(binding.nativeWorkspaceId) ? undefined : binding;
  }

  /** The same for one that is away too: only to archive it, to bring it back, and to list it as archived. */
  known(workspaceId: string): RemoteWorkspaceBinding | undefined {
    const row = this.db.prepare("SELECT * FROM active_remote_workspace_bindings WHERE workspace_id = ?").get(workspaceId) as BindingRow | undefined;
    return row ? bindingOf(row) : undefined;
  }

  /** Every readable binding of one host profile; unreadable rows are skipped. */
  list(hostId: string, profileId: string): RemoteWorkspaceBinding[] {
    return this.all(hostId, profileId).filter(binding => !this.away.has(binding.nativeWorkspaceId));
  }

  listAway(hostId: string, profileId: string): RemoteWorkspaceBinding[] {
    return this.away.size ? this.all(hostId, profileId).filter(binding => this.away.has(binding.nativeWorkspaceId)) : [];
  }

  private all(hostId: string, profileId: string): RemoteWorkspaceBinding[] {
    const rows = this.db.prepare(
      "SELECT * FROM active_remote_workspace_bindings WHERE host_id = ? AND profile_id = ? ORDER BY workspace_id",
    ).all(hostId, profileId) as BindingRow[];
    return rows.map(bindingOf).filter((binding): binding is RemoteWorkspaceBinding => binding !== undefined);
  }

  /** Compare-and-set on the generation the caller last saw. */
  remap(
    workspaceId: string,
    expectedGeneration: number,
    to: Pick<RemoteWorkspaceBinding, "nativeWorkspaceId" | "repositoryId">,
  ): RemoteWorkspaceBinding {
    const target = RemoteWorkspaceBindingSchema.pick({ nativeWorkspaceId: true, repositoryId: true }).parse(to);
    let changes: number;
    try {
      changes = withImmediate(this.db, () => this.db.prepare(`
        UPDATE remote_workspace_bindings
        SET native_workspace_id = ?, repository_id = ?, generation = generation + 1, updated_at = ?
        WHERE workspace_id = ? AND generation = ?
      `).run(target.nativeWorkspaceId, target.repositoryId, this.now(), workspaceId, expectedGeneration).changes);
    } catch (error) {
      if (isUniqueViolation(error)) throw new WorkspaceBindingConflictError("That native workspace is already bound to another remote workspace.");
      throw error;
    }
    if (changes !== 1) throw new WorkspaceBindingConflictError(`Workspace ${workspaceId} is not at generation ${expectedGeneration}.`);
    const next = this.get(workspaceId);
    if (!next) throw new WorkspaceBindingConflictError(`Workspace ${workspaceId} could not be read after remapping.`);
    return next;
  }
}
