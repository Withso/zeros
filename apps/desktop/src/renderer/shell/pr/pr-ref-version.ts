import { registerPrWorkspaceCacheForget } from "./pr-cache-forget";
import { setCloudGithubPrRefVersion } from "../../platform/cloud-github-pr-ref-version";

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
  for (const id of new Set(workspaceIds)) {
    versions.delete(id);
    versions.set(id, ++version);
  }
  while (versions.size > 128) versions.delete(versions.keys().next().value!);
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

registerPrWorkspaceCacheForget(id => { versions.delete(id); turns.delete(id); });
// A cloud PR answer shared between views ends when its workspace's refs change.
setCloudGithubPrRefVersion(workspacePrRefVersion);
