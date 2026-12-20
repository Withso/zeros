import type { WorkspaceState } from "../../state/store";
import { selectActiveFolder, selectWorkbench } from "../../state/workspace-store";

/** The workspace file the side panel's active File tab shows, or null. Skill
 *  sources and file groups are not workspace files. */
export function shownWorkbenchFile(
  state: WorkspaceState,
): { folder: string; path: string } | null {
  const folder = selectActiveFolder(state);
  if (!folder) return null;
  const { tabs, activeId } = selectWorkbench(state);
  const tab = tabs.find((candidate) => candidate.id === activeId);
  const path = tab?.type === "files" && !tab.skillSource && !tab.fileGroup ? tab.filePath?.trim() : undefined;
  return path ? { folder, path } : null;
}
