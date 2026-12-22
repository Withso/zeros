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
  /** Whether the connection still lets this device see the workspace. */
  shows(workspace: SavedWorkspace): boolean;
}

/**
 * The names of the workspaces each paired computer last confirmed, so the
 * sidebar lists them before any connection. Kept whether or not chats are.
 */
export class SavedWorkspaceLists {
  /** What the window was given or sent, by computer: it hears of each when access ends. */
  private readonly told = new Map<string, readonly string[]>();

  constructor(private readonly deps: SavedWorkspacesDeps) {}

  start(): void {
    this.told.clear();
  }

  known(hostId: string): readonly string[] {
    return this.told.get(hostId) ?? [];
  }

  async list(fits: (list: SavedWorkspaces) => SavedWorkspaces | null): Promise<SavedWorkspaces[]> {
    const accountId = this.deps.account(), store = this.deps.store();
    if (accountId === undefined || !store) return [];
    const lists = (await store.list(accountId)).flatMap(list => fits(list) ?? []);
    for (const { hostId, workspaces } of lists) this.told.set(hostId, workspaces.map(row => row.workspaceId));
    return lists;
  }

  /** `host` is asked again right before the write: undefined once the connection that listed these is gone. */
  async save(hostId: string, workspaces: readonly SavedWorkspace[], host: () => ListedHost | undefined): Promise<void> {
    this.told.set(hostId, [...new Set([...this.known(hostId), ...workspaces.map(row => row.workspaceId)])]);
    await this.update(hostId, before => {
      const now = host();
      if (!now) return;
      const { pairingId, organizationId = before?.pairingId === now.pairingId ? before.organizationId : undefined, enrolled } = now;
      return { pairingId, enrolled, ...(organizationId !== undefined && { organizationId }), workspaces: workspaces.filter(row => now.shows(row)) };
    });
  }

  organization(hostId: string, organizationId: string | null): Promise<void> {
    return this.change(hostId, list => ({ ...list, organizationId }));
  }

  async remove(hostId: string, workspaceIds: readonly string[]): Promise<void> {
    if (!workspaceIds.length) return;
    try {
      await this.change(hostId, list => ({ ...list, workspaces: list.workspaces.filter(row => !workspaceIds.includes(row.workspaceId)) }));
    } catch {
      // Without its names until the next list, rather than with one this person may no longer see.
      const accountId = this.deps.account();
      if (accountId !== undefined) this.deps.store()?.clear({ accountId, hostId });
    }
  }

  private change(hostId: string, change: (list: WorkspaceNames) => WorkspaceNames): Promise<void> {
    return this.update(hostId, before => {
      if (!before) return;
      const { accountId: _account, hostId: _host, savedAt: _at, ...list } = before;
      return change(list);
    });
  }

  private async update(hostId: string, change: Parameters<StoredWorkspaceNames["update"]>[1]): Promise<void> {
    const accountId = this.deps.account();
    if (accountId !== undefined) await this.deps.store()?.update({ accountId, hostId }, change);
  }
}
