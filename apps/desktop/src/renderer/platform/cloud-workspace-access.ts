import { useSyncExternalStore } from "react";
import { isRemoteDestinationValue } from "@zeros/protocol/remote-host";
import { isCloudWorkspace } from "./bridge/cloud-workspace-key";
import { onRemoteRouterChange, remoteRouter } from "./bridge/remote-router";

/** Whether `localhost` means this very computer in that workspace. */
export const workspaceOnThisComputer = (folder: string): boolean => !isCloudWorkspace(folder) && !isRemoteDestinationValue(folder);

/** Whether that workspace's own pages come from another computer that offers them. */
export const pagesOfAnotherComputer = (folder: string): boolean => isRemoteDestinationValue(folder) && !!remoteRouter()?.opensPages(folder);

/** Whether a page that runs beside the workspace can be shown. Another computer says so itself. */
export function workspacePreviewAvailable(folder: string): boolean {
  return workspaceOnThisComputer(folder) || pagesOfAnotherComputer(folder);
}

/** The same, and it follows what the computer says. */
export const usePreviewAvailable = (folder: string): boolean =>
  useSyncExternalStore(onRemoteRouterChange, () => workspacePreviewAvailable(folder), () => workspacePreviewAvailable(folder));

/** Why a page that runs beside the workspace can't be shown. Null: it can. */
export function previewUnavailable(folder: string): string | null {
  if (workspacePreviewAvailable(folder)) return null;
  return `Previews aren’t available ${isCloudWorkspace(folder) ? "in cloud workspaces" : "on other computers"} yet`;
}
