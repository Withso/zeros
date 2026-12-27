import { captureDeferredFocus, whenWindowFocused } from "@/renderer/shared/ui/deferred-focus";
import { navigationFocusPending, settleNavigationFocus } from "@/renderer/shared/ui/navigation-focus";
import { isFocusHeldElsewhere } from "./composer-focus";

/** Hand the keyboard to a composer that just became the active chat's. `owns` rechecks at the moment of
 *  the attempt that it still is. Returns a cancel for the effect cleanup. */
export function scheduleComposerFocus(editor: HTMLElement, owns: () => boolean, focus: () => void): () => void {
  // A link, ⌘T or opening a workspace hands the keyboard here even from the workbench.
  const navigation = navigationFocusPending();
  // A box left with text selected still has that selection when its chat comes back.
  const intent = { navigation, ownSelection: true };
  const mayFocus = captureDeferredFocus(editor, intent);
  let cancelled = false;
  let stopWaiting = () => {};
  const attempt = (waited: boolean) => {
    const allowed = waited ? captureDeferredFocus(editor, intent)() : mayFocus();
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

const focusRequestListeners = new Set<() => void>();

/** Ask the active chat's composer to take the keyboard, such as when the side panel that held it hides.
 *  The usual handoff rules still apply: an open dialog or a real input elsewhere keeps focus. */
export function requestComposerFocus(): void {
  for (const listener of [...focusRequestListeners]) listener();
}

/** Composer-side subscription: each request hands focus to `editor` while `owns()` holds. Returns a
 *  cancel that also stops a pending handoff. */
export function listenForComposerFocusRequests(
  editor: HTMLElement,
  owns: () => boolean,
  focus: () => void,
): () => void {
  let cancelPending = () => {};
  const listener = () => {
    if (!owns()) return;
    cancelPending();
    cancelPending = scheduleComposerFocus(editor, owns, focus);
  };
  focusRequestListeners.add(listener);
  return () => {
    focusRequestListeners.delete(listener);
    cancelPending();
  };
}
