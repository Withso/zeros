import { isCloudWorkspace, parseCloudWorkspaceKey } from "../platform/bridge/cloud-workspace-key";
import { isRemoteDestinationValue } from "../state/remote-destination";

/** Whether a background surface (sidebar badges, run activity) may read this workspace's machine. A Local workspace
 * runs on this Mac; a cloud workspace's VM is called only while it is the selected one, as Conductor does, so a
 * list of rows never connects to every running VM. Another computer is never asked for a row. A row that may not read
 * keeps its last confirmed value. */
export function readsWorkspaceMachine(path: string, selectedFolder: string | null): boolean {
  if (isRemoteDestinationValue(path)) return false;
  if (!isCloudWorkspace(path)) return true;
  const row = parseCloudWorkspaceKey(path), selected = parseCloudWorkspaceKey(selectedFolder);
  return !!row && !!selected && row.organizationId === selected.organizationId && row.workspaceId === selected.workspaceId;
}
