
import type { Workspace } from "../git";
import { cloudWorkspaceKey, parseCloudWorkspaceKey } from "./cloud-workspace-key";
import { cloudRepositoryTargets } from "./cloud-repository-routing";
import { isRemoteDestinationValue } from "@zeros/protocol/remote-host";
import { runtimeExecutionKey, type RuntimeClient } from "./ws-client";
import { requestWorkspaceList } from "./workspace-bridge";
import {
  repoRootForCwd,
  workspaceIdForCwd,
  folderIsWithinRoot,
} from "../../state/workspace-resolution";

interface WorkspaceLookup {
  key: string;
  rows: Workspace[];
  pending: Promise<Workspace[]> | null;
}
const lookups = new WeakMap<RuntimeClient, WorkspaceLookup>();
function lookupFor(bridge: RuntimeClient): WorkspaceLookup {
  const key = bridge.executionIdentity
    ? runtimeExecutionKey(bridge.executionIdentity)
    : "local:sidecar";
  let lookup = lookups.get(bridge);
  if (!lookup || lookup.key !== key) {
    lookup = { key, rows: [], pending: null };
    lookups.set(bridge, lookup);
  }
  return lookup;
}

/** Synchronous ownership from the exact runtime's confirmed workspace rows. */
export function cachedBridgeWorkspaceRootForCwd(
  bridge: RuntimeClient,
  cwd: string,
): string | null {
  return (
    lookupFor(bridge)
      .rows.flatMap((row) => [row.path, row.repoRoot])
      .filter((root): root is string => !!root && folderIsWithinRoot(cwd, root))
      .sort((a, b) => b.length - a.length)[0] ?? null
  );
}

export async function refillBridgeWorkspaces(
  bridge: RuntimeClient,
): Promise<Workspace[]> {
  const lookup = lookupFor(bridge);
  if (!lookup.pending) {
    lookup.pending = requestWorkspaceList(bridge)
      .then((workspaces) => {
        lookup.rows = workspaces;
        return workspaces;
      })
      .finally(() => {
        lookup.pending = null;
      });
  }
  return lookup.pending;
}

export async function resolveBridgeWorkspaceIdForCwd(
  bridge: RuntimeClient,
  cwd: string | null | undefined,
): Promise<string | null> {
  if (isRemoteDestinationValue(cwd)) return null;
  const cloud = parseCloudWorkspaceKey(cwd);
  if (cloud) {
    // One repository of a workspace of several is a target of its own: without its folder, a path in it would be
    // looked for in the project folder. Any other folder belongs to the workspace as a whole.
    const workspace = cloudWorkspaceKey(cloud), folder = `${workspace}/${cloud.relativePath}`;
    return cloudRepositoryTargets(workspace).includes(folder) ? folder : workspace;
  }
  const cached = workspaceIdForCwd(cwd, lookupFor(bridge).rows);
  if (cached) return cached;
  const fresh = await refillBridgeWorkspaces(bridge);
  return workspaceIdForCwd(cwd, fresh);
}

export async function resolveExactBridgeWorkspaceIdForCwd(
  bridge: RuntimeClient,
  cwd: string,
): Promise<string | null> {
  const lookup = lookupFor(bridge);
  const exactId = (rows: Workspace[]) =>
    rows.find(({ path }) => folderIsWithinRoot(cwd, path) && folderIsWithinRoot(path, cwd))?.id ?? null;
  const cached = exactId(lookup.rows);
  if (cached) return cached;
  const fresh = await refillBridgeWorkspaces(bridge);
  return lookup === lookupFor(bridge) ? exactId(fresh) : null;
}

/** The env vault fallback needs the main checkout's root, not the linked worktree root. */
export async function resolveBridgeRepoRootForCwd(
  bridge: RuntimeClient,
  cwd: string | null | undefined,
): Promise<string | null> {
  const cached = repoRootForCwd(cwd, lookupFor(bridge).rows);
  if (cached) return cached;
  const fresh = await refillBridgeWorkspaces(bridge);
  return repoRootForCwd(cwd, fresh);
}
