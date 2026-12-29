import type { Action } from "../../state/workspace-store";
import { useWorkspaceStore } from "../../state/store";
import { workbenchScopeForFolder } from "../../state/workspace-store";
import { buildDirectFileOpenAction } from "./direct-file-open";
import { defaultScopeFor, type FileReveal } from "./tab-model";

/** Opens a file of a workspace in its Files tab, at a line when one is given. */
export function openWorkspaceFile(
  dispatch: (action: Action) => void,
  folder: string,
  path: string,
  line?: Pick<FileReveal, "line" | "column">,
): void {
  const scope = workbenchScopeForFolder(folder);
  const state = useWorkspaceStore.getState().workbenchByScope[scope] ?? defaultScopeFor(scope);
  dispatch(buildDirectFileOpenAction(state.tabs, path, {
    scope,
    literalPath: true,
    preferredExistingTabId: state.activeId,
    line,
  }));
}
