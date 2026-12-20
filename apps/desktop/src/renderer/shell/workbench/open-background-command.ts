import { useOpenBackgroundCommand } from "../../features/agent/background-commands";
import { useWorkspaceStore, workbenchScopeForFolder } from "../../state/workspace-store";
import { createAgentsTab } from "./tab-model";
import { requestWorkbenchReveal } from "./workbench-visibility-controller";

/** Show one background command's output in its workspace's Agents tab. */
export function openBackgroundCommand(folder: string, chatId: string, taskId: string): void {
  const scope = workbenchScopeForFolder(folder);
  useOpenBackgroundCommand.getState().open(scope, chatId, taskId);
  // The Agents tab is a singleton: adding it activates the existing one.
  useWorkspaceStore.getState().dispatch({ type: "ADD_WORKBENCH_TAB", tab: createAgentsTab(), scope });
  requestWorkbenchReveal();
}
