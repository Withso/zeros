import { useEffect } from "react";
import { workspacePreviewAvailable } from "../platform/cloud-workspace-access";
import { handleShortcut } from "../state/shortcuts";
import { useWorkspaceStore, workbenchScopeKey } from "../state/workspace-store";

import { isMacCursorKey } from "./editable-target";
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
  const available = openBrowserHotkeyEnabled(enabled, scope);
  useEffect(() => {
    if (!available) return;
    const controller = new AbortController();
    const handler = (event: KeyboardEvent) => {
      if (!isMacCursorKey(event)) handleShortcut(event, "open-browser", openBrowser, controller.signal);
    };
    window.addEventListener("keydown", handler);
    return () => {
      controller.abort();
      window.removeEventListener("keydown", handler);
    };
  }, [available, openBrowser]);
}
