import { useCallback, useEffect, useRef } from "react";
import { requestComposerFocus } from "../../features/agent/composer-focus-handoff";
import { WORKBENCH_COLUMN_ATTR } from "../conversation/pane-sizing";

/** True when `element` sits inside the side panel (Workbench column). */
export function focusIsInWorkbench(element: Element | null | undefined): boolean {
  return typeof element?.closest === "function" && element.closest(`[${WORKBENCH_COLUMN_ATTR}]`) !== null;
}

/** Hiding the side panel leaves whatever held focus in it (a diff, the file list) inert, so the active
 *  chat's composer takes the keyboard instead. Call the returned function just before the user's toggle:
 *  it records whether focus was in the panel, and the handoff runs once the hide has committed. */
export function useWorkbenchHideFocusHandoff(collapsed: boolean): () => void {
  const pendingRef = useRef(false);
  useEffect(() => {
    if (collapsed && pendingRef.current) requestComposerFocus();
    pendingRef.current = false;
  }, [collapsed]);
  return useCallback(() => {
    pendingRef.current = focusIsInWorkbench(document.activeElement);
  }, []);
}
