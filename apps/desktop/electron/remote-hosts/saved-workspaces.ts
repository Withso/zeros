import { REMOTE_DIRECTORY_MIN_AGE_MS } from "@zeros/protocol/remote-directory";
import type { SavedWorkspace, SavedWorkspaces, StoredWorkspaceNames, WorkspaceNames } from "./workspace-storage";

export interface SavedWorkspacesDeps {
  account(): string | undefined;
  store(): StoredWorkspaceNames | undefined;
}

/** A computer as this device knows it while it writes. */
export interface ListedHost {
  pairingId: string;
  organizationId?: string | null;
  enrolled: boolean;
  /** False: only the repository's name is kept of each. */
  names: boolean;
  /** Whether the connection still lets this device see the workspace. */
  shows(workspace: SavedWorkspace): boolean;
}

type Limit = NonNullable<SavedWorkspaces["limit"]>;
/** More than the time a message takes. */
const SAME_END_MS = 10_000;

const unnamed = (row: SavedWorkspace): SavedWorkspace => ({ ...row, name: row.repository.name });

/**
 * The names of the workspaces each paired computer last confirmed, so the
 * sidebar lists them before any connection. Kept whether or not chats are, and
 * shown while the computer or Zeros confirmed this person within its limit.
 */
export class SavedWorkspaceLists {
  /** What the window was given or sent, by computer: it hears of each when access ends. */
  private readonly told = new Map<string, readonly string[]>();
  private readonly limits = new Map<string, Limit>();

  constructor(private readonly deps: SavedWorkspacesDeps) {}

  start(): void {
    this.told.clear();
    this.limits.clear();
  }

  /** Until when its names may show. Undefined: no limit. */
  openUntil(hostId: string): number | undefined {
    return this.limits.get(hostId)?.until;
  }

  /** From here Zeros is asked about a computer that is away, so its names don't go and come back. */
  askFrom(hostId: string): number | undefined {
    const limit = this.limits.get(hostId);
    return limit && limit.until - limit.ageMs / 4;
  }

  known(hostId: string): readonly string[] {
    return this.told.get(hostId) ?? [];
  }

  async list(fits: (list: SavedWorkspaces) => SavedWorkspaces | null): Promise<SavedWorkspaces[]> {
    const accountId = this.deps.account(), store = this.deps.store();
    if (accountId === undefined || !store) return [];
    const stored = await store.list(accountId);
    for (const { hostId, limit } of stored) if (limit && !this.limits.has(hostId)) this.limits.set(hostId, limit);
    const lists = stored.flatMap(list => fits(list) ?? []);
    for (const { hostId, workspaces } of lists) this.told.set(hostId, workspaces.map(row => row.workspaceId));
    return lists;
  }

  /** `host` is asked again right before the write: undefined once the connection that listed these is gone. */
  async save(hostId: string, workspaces: readonly SavedWorkspace[], host: () => ListedHost | undefined): Promise<void> {
    this.told.set(hostId, [...new Set([...this.known(hostId), ...workspaces.map(row => row.workspaceId)])]);
    await this.update(hostId, before => {
      const now = host();
      if (!now) return;
      const { pairingId, organizationId = before?.pairingId === now.pairingId ? before.organizationId : undefined, enrolled } = now, limit = this.kept(hostId);
      return {
        pairingId, enrolled, ...(organizationId !== undefined && { organizationId }), ...(limit && { limit }),
        workspaces: workspaces.filter(row => now.shows(row)).map(now.names ? row => row : unnamed),
      };
    });
  }

  /** The computer said how long it may still work without news. Null: no limit. */
  async answered(hostId: string, at: number, expiresInMs: number | null): Promise<void> {
    const before = this.limits.get(hostId), until = at + (expiresInMs ?? 0);
    if (expiresInMs === null) this.limits.delete(hostId);
    // A countdown ends where it did before. Anything else is newer news, told with its whole time left.
    else this.limits.set(hostId, { until, ageMs: before && (expiresInMs === 0 || Math.abs(until - before.until) < SAME_END_MS) ? before.ageMs : Math.max(expiresInMs, REMOTE_DIRECTORY_MIN_AGE_MS) });
    await this.keepLimit(hostId);
  }

  /** Zeros names this pairing for the computer. */
  async confirmed(hostId: string, at: number): Promise<void> {
    const limit = this.limits.get(hostId);
    if (!limit || at + limit.ageMs <= limit.until) return;
    this.limits.set(hostId, { ...limit, until: at + limit.ageMs });
    await this.keepLimit(hostId);
  }

  /** Those of a project this person no longer has there, or whose project the computer never named. */
  async outside(hostId: string, projects: readonly string[]): Promise<string[]> {
    const accountId = this.deps.account(), list = accountId === undefined ? undefined : (await this.deps.store()?.list(accountId))?.find(entry => entry.hostId === hostId);
    return list?.workspaces.filter(({ projectId }) => !projectId || !projects.includes(projectId)).map(row => row.workspaceId) ?? [];
  }

  /** Its organization forbids what a name could say of a chat. */
  async withoutNames(hostId: string): Promise<void> {
    await this.edit(hostId, rows => rows.map(unnamed));
  }

  organization(hostId: string, organizationId: string | null): Promise<void> {
    return this.change(hostId, list => ({ ...list, organizationId }));
  }

  async remove(hostId: string, workspaceIds: readonly string[]): Promise<void> {
    if (workspaceIds.length) await this.edit(hostId, rows => rows.filter(row => !workspaceIds.includes(row.workspaceId)));
  }

  /** Those the computer listed now. */
  retain(hostId: string, workspaceIds: readonly string[]): Promise<void> {
    return this.edit(hostId, rows => rows.filter(row => workspaceIds.includes(row.workspaceId)));
  }

  /** Rounded down, so confirmations that follow each other rarely write. */
  private kept(hostId: string): Limit | undefined {
    const limit = this.limits.get(hostId);
    if (!limit) return;
    const step = Math.ceil(limit.ageMs / 8);
    return { ...limit, until: Math.floor(limit.until / step) * step };
  }

  private keepLimit(hostId: string): Promise<void> {
    return this.change(hostId, ({ limit: _before, ...list }) => {
      const limit = this.kept(hostId);
      return { ...list, ...(limit && { limit }) };
    });
  }

  private async edit(hostId: string, edit: (rows: SavedWorkspace[]) => SavedWorkspace[]): Promise<void> {
    try {
      await this.change(hostId, list => ({ ...list, workspaces: edit(list.workspaces) }));
    } catch {
      // Without its names until the next list, rather than with one this person may no longer see.
      const accountId = this.deps.account();
      if (accountId !== undefined) this.deps.store()?.clear({ accountId, hostId });
    }
  }

  private change(hostId: string, change: (list: WorkspaceNames) => WorkspaceNames): Promise<void> {
    return this.update(hostId, before => {
      if (!before) return;
      const { accountId: _account, hostId: _host, ...list } = before;
      return change(list);
    });
  }

  private async update(hostId: string, change: Parameters<StoredWorkspaceNames["update"]>[1]): Promise<void> {
    const accountId = this.deps.account();
    if (accountId !== undefined) await this.deps.store()?.update({ accountId, hostId }, change);
  }
}
