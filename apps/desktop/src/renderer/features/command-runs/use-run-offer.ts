import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { parseRemoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { availableWorkspaceSyncFolder } from "../../../../shared/workspace-sync";
import { parseCloudWorkspaceKey } from "../../platform/bridge/cloud-workspace-key";
import { activeRemoteHostBridge } from "../../platform/bridge/remote-host-bridge";
import { isElectron } from "../../platform/runtime";
import { startWorkspaceSyncStatus, useWorkspaceSyncStatus } from "../../platform/workspace-sync";
import { cloudWorkspaceDocument } from "../../state/cloud-workspace-catalog";
import { isRemoteDestinationValue } from "../../state/remote-destination";
import { NOT_CONNECTED } from "../remote-hosts/remote-chat-words";
import { useLocalCopyRoot } from "../repositories/local-copy-root";
import type { CommandPlace } from "./command-runs";
import { followPlaceState, placeState } from "./place";

export interface RunOffer {
  label: string;
  place: CommandPlace;
  /** The click wakes its workspace first. */
  asleep?: true;
  /** Why it doesn't work now. */
  off?: string;
  /** The same on this Mac, where the workspace isn't on it. */
  here?: CommandPlace;
}

const none = () => null;

/** Something of a workspace that changes with it. `read` stays the same function. */
function useOfPlace<T extends string>(folder: string | null, read: (folder: string) => T | null): T | null {
  return useSyncExternalStore(
    useCallback((listener: () => void) => folder ? followPlaceState(folder, listener) : () => {}, [folder]),
    useCallback(() => folder ? read(folder) : null, [folder, read]), none);
}

/** The computer that Run names, for a workspace on another one. */
function computerName(folder: string): string | null {
  const target = parseRemoteWorkspaceKey(folder);
  return target && (activeRemoteHostBridge()?.host(target.hostId)?.name ?? null);
}

/** `owner/repo`. A cloud workspace of several has no single folder here unless it is synced. */
function repositoryOf(folder: string): string | null {
  if (isRemoteDestinationValue(folder)) return activeRemoteHostBridge()?.rows.view().find(row => row.key === folder)?.github ?? null;
  const cloud = parseCloudWorkspaceKey(folder), doc = cloud ? cloudWorkspaceDocument(cloud) : undefined;
  return doc && !doc.repositories ? `${doc.repository.owner}/${doc.repository.name}` : null;
}

/** This Mac's copy of a cloud workspace that has one, else its folder of the repository. */
function useFolderHere(folder: string | null): string | null {
  const elsewhere = isElectron() ? folder : null, cloud = elsewhere ? parseCloudWorkspaceKey(elsewhere) : null, workspaceId = cloud?.workspaceId ?? null;
  useEffect(() => workspaceId ? startWorkspaceSyncStatus() : undefined, [workspaceId]);
  const copy = availableWorkspaceSyncFolder(useWorkspaceSyncStatus(workspaceId));
  const root = useLocalCopyRoot(useOfPlace(elsewhere, repositoryOf) ?? undefined);
  if (!elsewhere) return null;
  if (copy?.startsWith("/")) return cloud?.relativePath ? `${copy}/${cloud.relativePath}` : copy;
  return root ?? null;
}

/** What Run does for a block in a text of `folder`, or null where this person can't open a terminal. */
export function useRunOffer(folder: string | null): RunOffer | null {
  const remote = isRemoteDestinationValue(folder), elsewhere = remote || !!(folder && parseCloudWorkspaceKey(folder));
  const state = useOfPlace(folder, placeState), computer = useOfPlace(remote ? folder : null, computerName);
  const folderHere = useFolderHere(state && elsewhere ? folder : null);
  const here = useOfPlace(folderHere, placeState) === "ready" ? folderHere : null;
  return useMemo(() => !folder || !state ? null : {
    label: remote ? `Run on ${computer ?? "that computer"}` : elsewhere ? "Run in cloud" : "Run",
    place: { folder, cwd: folder },
    ...(state === "wakes" && { asleep: true as const }),
    ...(state === "asleep" && { off: "The workspace is asleep" }),
    ...(state === "away" && { off: NOT_CONNECTED }),
    ...(here && { here: { folder, cwd: here, here: true as const } }),
  }, [folder, state, remote, elsewhere, computer, here]);
}
