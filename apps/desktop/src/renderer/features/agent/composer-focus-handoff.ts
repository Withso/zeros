import { captureDeferredFocus, whenWindowFocused } from "@/renderer/shared/ui/deferred-focus";
import { navigationFocusPending, settleNavigationFocus } from "@/renderer/shared/ui/navigation-focus";
import { isFocusHeldElsewhere } from "./composer-focus";

/** Hand the keyboard to a composer that just became the active chat's. `owns` rechecks at the moment of
 *  the attempt that it still is. Returns a cancel for the effect cleanup. */
export function scheduleComposerFocus(editor: HTMLElement, owns: () => boolean, focus: () => void): () => void {
  // A link, ⌘T or opening a workspace hands the keyboard here even from the workbench.
  const navigation = navigationFocusPending();
  const mayFocus = captureDeferredFocus(editor, { navigation });
  let cancelled = false;
  let stopWaiting = () => {};
  const attempt = (waited: boolean) => {
    const allowed = waited ? captureDeferredFocus(editor, { navigation })() : mayFocus();
    // A fast re-switch may have moved on since the effect ran.
    if (cancelled || !allowed || !owns()) return;
    const paneRoot = editor.closest("[data-pane-root]");
    if (!(navigation && navigationFocusPending()) &&
      isFocusHeldElsewhere({ activeElement: editor.ownerDocument.activeElement, paneRoot })) return;
    focus();
    if (navigation) settleNavigationFocus();
  };
  // Defer one microtask: a just-revealed retained layer clears its `inert` this commit, and a pane/tab
  // click blurs the previous composer as its default action — both must settle before we read
  // document.activeElement and move focus.
  queueMicrotask(() => {
    if (!cancelled) stopWaiting = whenWindowFocused(editor, attempt);
  });
  return () => { cancelled = true; stopWaiting(); };
}
