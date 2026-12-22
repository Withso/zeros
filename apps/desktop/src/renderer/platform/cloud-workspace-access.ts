import { isRemoteDestinationValue } from "@zeros/protocol/remote-host";
import { isCloudWorkspace } from "./bridge/cloud-workspace-key";

// A loopback address on another computer cannot be opened on this one.
export function workspacePreviewAvailable(folder: string): boolean {
  return !isCloudWorkspace(folder) && !isRemoteDestinationValue(folder);
}
