import { useShortcut } from "../state/shortcuts";
import { useWorkspaceDispatch } from "../state/store";

/** ⇧⌘H opens Home (the Dashboard), as the sidebar's Home row does. It types
 *  nothing, so it also works in the composer and in a terminal. */
export function useGoHomeHotkey(): void {
  const dispatch = useWorkspaceDispatch();
  useShortcut("go-home", () => dispatch({ type: "SET_ACTIVE_PAGE", page: "dashboard" }), { once: true });
}
