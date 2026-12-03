import { registerPrWorkspaceCacheForget } from "./pr-cache-forget";

const versions = new Map<string, number>();
const turns = new Map<string, number>();
let version = 0, coarseVersion = 0;

/** Ref hints share the Git refresh bus, but ordinary file writes must not
 * bypass the GitHub observation cadence. No reads or timers start here. */
export function invalidateWorkspacePrRefs(workspaceIds?: readonly string[]): void {
  if (!workspaceIds?.length) {
    coarseVersion = ++version;
    versions.clear();
    return;
  }
  for (const id of new Set(workspaceIds)) bump(id);
}

/** Versions never go backwards: the Mac PR reader treats an unchanged version as proof its cached checkout is still
 * current. An evicted entry raises the floor every workspace reads from, so it cannot fall back to an older value. */
function bump(id: string): void {
  versions.delete(id);
  versions.set(id, ++version);
  while (versions.size > 128) {
    const [, evicted] = versions.entries().next().value!;
    versions.delete(versions.keys().next().value!);
    coarseVersion = Math.max(coarseVersion, evicted);
  }
}

export function workspacePrRefVersion(workspaceId: string): number {
  return Math.max(coarseVersion, versions.get(workspaceId) ?? 0);
}

/** A completed Cloud turn can create a PR without writing any Git refs. */
export function recordWorkspacePrTurns(workspaceIds: readonly string[]): void {
  for (const id of new Set(workspaceIds)) {
    turns.delete(id);
    turns.set(id, ++version);
  }
  while (turns.size > 128) turns.delete(turns.keys().next().value!);
}

export function workspacePrTurnVersion(workspaceId: string): number {
  return turns.get(workspaceId) ?? 0;
}

// Clearing a workspace's PR presentation keeps its acknowledged ref version: returning to an older value would tell
// the Mac PR reader nothing changed since before the notice. (Bumping it would retrigger the refusal that cleared it.)
registerPrWorkspaceCacheForget(id => { turns.delete(id); });
