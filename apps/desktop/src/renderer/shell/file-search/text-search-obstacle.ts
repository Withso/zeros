import { isCloudWorkspace } from "../../platform/bridge/cloud-workspace-key";
import { isRemoteDestinationValue } from "../../state/remote-destination";
import { shortcutText } from "../../state/shortcuts";

/** Why the files of what is open can't be searched. */
export interface TextSearchObstacle {
  title: string;
  detail?: string;
}

/** What keeps the text of this workspace's files from being searched, by where the workspace is. */
export function textSearchObstacle(folder: string): TextSearchObstacle | null {
  const place = isRemoteDestinationValue(folder) ? "a workspace on another computer" : isCloudWorkspace(folder) ? "a cloud workspace" : null;
  if (!place) return null;
  const byName = shortcutText("search-files");
  return { title: `This isn’t available in ${place} yet.`, detail: byName && `${byName} still finds a file by its name.` };
}
