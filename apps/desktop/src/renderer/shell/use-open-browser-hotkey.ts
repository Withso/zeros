import { usePreviewAvailable, workspacePreviewAvailable } from "../platform/cloud-workspace-access";
import { useShortcut } from "../state/shortcuts";
import { useWorkspaceStore, workbenchScopeKey } from "../state/workspace-store";

import { leavesMacCursorKeys } from "./editable-target";
import { useOpenBrowserInWorkbench } from "./workbench/use-open-browser";

/** Cloud workspaces have no Browser, so its key stands down there and
 * reaches whatever else handles it. */
export function openBrowserHotkeyEnabled(enabled: boolean, scope: string): boolean {
  return enabled && workspacePreviewAvailable(scope);
}

export function useOpenBrowserHotkey(
  enabled = true,
  onReveal?: () => void,
): void {
  const openBrowser = useOpenBrowserInWorkbench(onReveal);
  const scope = useWorkspaceStore(workbenchScopeKey);
  usePreviewAvailable(scope);
  const available = openBrowserHotkeyEnabled(enabled, scope);
  useShortcut("open-browser", () => void openBrowser(), { enabled: available, when: leavesMacCursorKeys });
}
