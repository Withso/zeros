import { isRemoteDestinationValue } from "../../state/remote-destination";
import { shortcutText } from "../../state/shortcuts";

/** Why the files of what is open can't be searched. */
export interface TextSearchObstacle {
  title: string;
  detail?: string;
  /** It goes away by itself. */
  pending?: true;
  /** What was found before may not be read any more. */
  denied?: true;
  action?: { label: string; variant: "primary" | "secondary"; run: () => void };
}

/** What keeps the text of this workspace's files from being searched at all, by where the workspace is. */
export function textSearchObstacle(folder: string): TextSearchObstacle | null {
  if (!isRemoteDestinationValue(folder)) return null;
  const byName = shortcutText("search-files");
  return { title: "This isn’t available in a workspace on another computer yet.", detail: byName && `${byName} still finds a file by its name.` };
}
