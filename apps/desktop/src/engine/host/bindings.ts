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
  error instanceof Error && /UNIQUE constraint failed|binding cannot be replaced|another binding's worktree/.test(error.message);

/**
 * The host's only source of native workspace identity for a remote workspace
 * UUID. A native workspace is bound to at most one UUID, and pointing a UUID
 * somewhere else always bumps its generation, so receipts and prompts taken
 * under the old mapping no longer match it.
 */
export class HostWorkspaceBindings {
  constructor(private readonly db: Database.Database, private readonly now: () => number = Date.now) {}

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
    return next;
  }

  /** Unreadable rows read as absent, which the acceptance boundary refuses. */
  get(workspaceId: string): RemoteWorkspaceBinding | undefined {
    const row = this.db.prepare("SELECT * FROM remote_workspace_bindings WHERE workspace_id = ?").get(workspaceId) as BindingRow | undefined;
    return row ? bindingOf(row) : undefined;
  }

  /** Every readable binding of one host profile; unreadable rows are skipped. */
  list(hostId: string, profileId: string): RemoteWorkspaceBinding[] {
    const rows = this.db.prepare(
      "SELECT * FROM remote_workspace_bindings WHERE host_id = ? AND profile_id = ? ORDER BY workspace_id",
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
