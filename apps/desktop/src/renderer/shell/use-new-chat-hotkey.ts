// New chat (⌘T; in a workbench terminal it is New terminal) and New terminal
// agent (⇧⌘T, while the feature is on), as new tabs of the chat pane.

import { requestNavigationFocus } from "../shared/ui/navigation-focus";
import { useAgentSessions } from "../features/agent/sessions-hooks";
import { useExperimentalFeature } from "../features/settings/experimental-features";
import { isShortcut, useShortcut } from "../state/shortcuts";
import { spawnNewChatTab } from "../state/spawn-default-chat";
import { spawnTerminalTab } from "../state/spawn-terminal-tab";
import { useWorkspaceDispatch, useWorkspaceStore } from "../state/store";
import { isRemoteDestinationValue } from "../state/remote-destination";
import { selectActiveFolder } from "../state/workspace-store";
import { workbenchTerminalTarget } from "./terminal/terminal-hotkeys";

export function useNewTabHotkeys(agentTabsEnabled = true): void {
  const dispatch = useWorkspaceDispatch();
  const sessions = useAgentSessions();
  const [terminalAgentsEnabled] = useExperimentalFeature("terminalAgents");
  const inFolder = (open: (folder: string) => void) => () => {
    const folder = selectActiveFolder(useWorkspaceStore.getState());
    if (!folder) return false;
    requestNavigationFocus();
    open(folder);
  };
  useShortcut("new-chat", inFolder((folder) => void spawnNewChatTab({ folder, sessions, dispatch })), {
    enabled: agentTabsEnabled,
    when: (event) => !(workbenchTerminalTarget(event.target) && isShortcut(event, "new-terminal")),
  });
  useShortcut("new-terminal-agent", inFolder((folder) => spawnTerminalTab({ folder, dispatch })), {
    enabled: agentTabsEnabled && terminalAgentsEnabled,
    when: () => !isRemoteDestinationValue(selectActiveFolder(useWorkspaceStore.getState())),
  });
}
