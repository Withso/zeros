import { getFocusInteractionVersion } from "./focus-navigation";

/** Open floating surfaces own focus even before their mount focus pass runs. */
export const OPEN_OVERLAY_SELECTOR =
  '[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"], [role="menu"][data-state="open"], [role="listbox"][data-state="open"]';

/** The element text is selected in, or null. A surface the person left, such as another chat's message box,
 * keeps its selection while it is inert or hidden: they are not reading or copying there, so it doesn't count. */
export function selectedTextOwner(doc: Document): Element | null {
  const selection = doc.getSelection();
  const anchor = selection && !selection.isCollapsed ? selection.anchorNode : null;
  const owner = anchor?.nodeType === 1 ? anchor as Element : anchor?.parentElement ?? null;
  return owner && !isConcealed(owner) ? owner : null;
}

/** Capture permission for one delayed focus transfer. Layout, I/O and React
 * commits may finish later; none may override an interaction that happened in
 * the meantime. The caller must also recheck its own current owner/lifetime. */
export function captureDeferredFocus(
  target: HTMLElement | null,
  /** `ownSelection`: text still selected in the target doesn't keep the keyboard from it. */
  options: { navigation?: boolean; ownSelection?: boolean } = {},
): () => boolean {
  if (!target) return () => false;
  const doc = target.ownerDocument;
  const active = doc.activeElement;
  const version = getFocusInteractionVersion();
  return () => {
    // A menu can unmount its origin, or a saving control inside this scope can
    // blur when disabled. Falling to body is still that handoff as long as no
    // newer interaction occurred; a live origin outside the scope is not,
    // unless it was hidden (a retained surface releasing focus as it hides).
    const originReleased = active && doc.activeElement === doc.body &&
      (!active.isConnected || target.contains(active) || isConcealed(active));
    if (
      version !== getFocusInteractionVersion() ||
      (doc.activeElement !== active && !originReleased) ||
      !doc.hasFocus() || doc.visibilityState === "hidden" ||
      !target.isConnected ||
      target.closest('[inert], [hidden], [aria-hidden="true"]') ||
      target.getClientRects().length === 0
    ) return false;
    // Tab-selected chrome and other editors keep their intentional focus, even
    // if a background operation requests focus after that selection was made.
    // An explicit navigation to this target overrides that.
    if (!options.navigation && active?.isConnected && active.getAttribute("data-zeros-focus-visible") === "true" &&
      !target.contains(active) && !isConcealed(active)) return false;
    const selected = selectedTextOwner(doc);
    if (selected && !(options.ownSelection && target.contains(selected))) return false;
    return !Array.from(doc.querySelectorAll(OPEN_OVERLAY_SELECTOR)).some(
      (overlay) => !overlay.contains(target),
    );
  };
}

/** Run `attempt` now in a focused window; otherwise once when the window next
 * gains focus, with `waited` set: coming forward bumps the interaction version
 * (blur, visibilitychange), so a permission captured before waiting is stale and
 * the caller captures again. A transfer requested while the app is in the background (a link
 * or Dock activation brings it forward afterwards) would else be refused by
 * captureDeferredFocus and never retried. Returns a cancel for the owner. */
export function whenWindowFocused(target: HTMLElement, attempt: (waited: boolean) => void): () => void {
  const doc = target.ownerDocument;
  const view = doc.defaultView;
  if (doc.hasFocus() || !view) {
    attempt(false);
    return () => {};
  }
  const onFocus = () => attempt(true);
  view.addEventListener("focus", onFocus, { once: true });
  return () => view.removeEventListener("focus", onFocus);
}

/** Inside a retained hidden surface. Chromium releases focus there only at its next rendering update. */
export function isConcealed(element: Element): boolean {
  return typeof element.closest === "function" && element.closest("[inert], [hidden]") !== null;
}
