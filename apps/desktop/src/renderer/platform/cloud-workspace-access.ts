import { useSyncExternalStore } from "react";
import { isRemoteDestinationValue } from "@zeros/protocol/remote-host";
import { isCloudWorkspace } from "./bridge/cloud-workspace-key";
import { onRemoteRouterChange, remoteRouter } from "./bridge/remote-router";

/** Whether `localhost` means this very computer in that workspace. */
export const workspaceOnThisComputer = (folder: string): boolean => !isCloudWorkspace(folder) && !isRemoteDestinationValue(folder);

/** Whether that workspace's own pages come from another computer that offers them. */
export const pagesOfAnotherComputer = (folder: string): boolean => isRemoteDestinationValue(folder) && !!remoteRouter()?.opensPages(folder);

/** The same, and it follows what the computer says. Undefined: nothing is known of that computer yet. */
export const usePagesElsewhere = (folder: string): boolean | undefined =>
  useSyncExternalStore(onRemoteRouterChange, () => isRemoteDestinationValue(folder) ? remoteRouter()?.opensPages(folder) : false, () => false);

/** Whether a page that runs beside the workspace can be shown. Another computer says so itself. */
export function workspacePreviewAvailable(folder: string): boolean {
  return workspaceOnThisComputer(folder) || pagesOfAnotherComputer(folder);
}

/** The same, and it follows what the computer says. */
export const usePreviewAvailable = (folder: string): boolean =>
  useSyncExternalStore(onRemoteRouterChange, () => workspacePreviewAvailable(folder), () => workspacePreviewAvailable(folder));

export const previewUnavailableWords = (cloud: boolean): string => `Previews aren’t available ${cloud ? "in cloud workspaces" : "on other computers"} yet`;

/** Why a page that runs beside the workspace can't be shown. Null: it can. */
export const previewUnavailable = (folder: string): string | null =>
  workspacePreviewAvailable(folder) ? null : previewUnavailableWords(isCloudWorkspace(folder));
