import { remoteTargetForValue } from "@zeros/protocol/remote-host";
import type { RemoteArchiveQuestion } from "@zeros/protocol/remote-archive";
import { archiveRefusal, mayBeArchived, NOT_CONNECTED, restoredOn, restoreRefusal } from "../features/remote-hosts/remote-chat-words";
import { activeRemoteHostBridge, type RemoteHostBridge } from "../platform/bridge/remote-host-bridge";
import { remoteWorkspaceRow } from "../platform/bridge/remote-panel-requests";
import { isRemoteUnavailableError, RemoteRefusedError } from "../platform/bridge/remote-unavailable";
import type { ArchiveResult, RestoreResult, Workspace } from "../platform/git";

/** What another computer asks before an archive stops or loses anything there. */
export class RemoteArchiveAsks extends Error {
  constructor(readonly question: RemoteArchiveQuestion) { super("That computer asks before it archives this workspace."); }
}

/** An archive that didn't come back as done, of a workspace that may be archived there all the same. */
export class RemoteArchiveOpen extends Error {}
export class RemoteArchiveUnchecked extends Error {}

async function there<T>(ask: (bridge: RemoteHostBridge) => Promise<T>, refusal: (reason: string) => Error): Promise<T> {
  const bridge = activeRemoteHostBridge();
  if (!bridge) throw new Error(NOT_CONNECTED);
  try { return await ask(bridge); }
  catch (error) {
    throw error instanceof RemoteRefusedError ? refusal(error.reason) : isRemoteUnavailableError(error) ? new Error(NOT_CONNECTED) : error;
  }
}

/** As `workspaceArchive`, for a workspace on another computer. `script`: why its archive script didn't do its part. */
export async function archiveRemoteWorkspace({ path }: Workspace, { keepBranch, confirmed, allowUnchecked }: { keepBranch?: boolean; confirmed?: string[]; allowUnchecked?: boolean } = {}, ready?: () => void): Promise<ArchiveResult & { script?: "failed" | "not-allowed" }> {
  const ask = (checkOnly = false) => there(bridge => bridge.archiveWorkspace(path, {
    ...(checkOnly && { checkOnly }), ...(keepBranch && { keepBranch }), ...(confirmed?.length && { confirmed }),
  }, allowUnchecked), reason => new (mayBeArchived(reason) ? RemoteArchiveOpen : Error)(archiveRefusal(reason)));
  if (ready && !allowUnchecked) {
    const check = await ask(true);
    if (!check) throw new RemoteArchiveUnchecked();
    if ("ask" in check) throw new RemoteArchiveAsks(check.ask);
    if ("archivedAt" in check) return { archivedAt: check.archivedAt, stashRef: null };
  }
  ready?.();
  const result = await ask();
  if (!result || "checked" in result) throw new RemoteArchiveUnchecked();
  if ("ask" in result) throw new RemoteArchiveAsks(result.ask);
  return { archivedAt: result.archivedAt, stashRef: null, ...(result.script && { script: result.script }) };
}

/** As `workspaceRestore`. */
export async function restoreRemoteWorkspace({ path, title, branch: before }: Workspace): Promise<RestoreResult> {
  const { branch, conflicts, branchWas, setupRestoreId } = await there(bridge => bridge.restoreWorkspace(path), reason => new Error(restoreRefusal(reason)));
  return {
    ...(setupRestoreId && { setupRestoreId }),
    restoredAt: Date.now(), path, branch, adaptations: branchWas ? [restoredOn(branchWas, before, branch)] : [],
    // It says how many files, not which.
    conflicts: Array.from({ length: conflicts }, () => ""),
    workspace: remoteWorkspaceRow(remoteTargetForValue(path)!, { title: title ?? null, branch }),
  };
}

/** An agent works there, and nobody else uses that workspace. Where others do, their computer asks, and says whose work it is. */
export function ownRemoteAgentWorks(key: string): boolean {
  const bridge = activeRemoteHostBridge(), access = bridge?.rows.view().find(row => row.key === key)?.access;
  return !!bridge?.activity(key) && (!access?.visibility || access.visibility === "private");
}
