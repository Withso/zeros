import { isRemoteDestinationValue } from "@zeros/protocol/remote-host";
import { isCloudWorkspace } from "./bridge/cloud-workspace-key";

// A loopback address on another computer cannot be opened on this one.
export function workspacePreviewAvailable(folder: string): boolean {
  return !isCloudWorkspace(folder) && !isRemoteDestinationValue(folder);
}

/** Why a page that runs beside the workspace can't be shown. Null: it can. */
export function previewUnavailable(folder: string): string | null {
  if (workspacePreviewAvailable(folder)) return null;
  return `Previews aren’t available ${isCloudWorkspace(folder) ? "in cloud workspaces" : "on other computers"} yet`;
}
