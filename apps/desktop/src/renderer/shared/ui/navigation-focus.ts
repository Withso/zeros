import { getInAppInteractionVersion } from "./focus-navigation";

let requestedAt: number | null = null;

/** An explicit navigation (opening a workspace, a link, ⌘T) hands the keyboard to the destination chat's
 *  composer, even from focus the composer would otherwise leave alone (a workbench tab). Valid until the
 *  next pointer or key input in the app, so the person's own later choice always wins. */
export function requestNavigationFocus(): void {
  requestedAt = getInAppInteractionVersion();
}

export function navigationFocusPending(): boolean {
  return requestedAt !== null && requestedAt === getInAppInteractionVersion();
}

export function settleNavigationFocus(): void {
  requestedAt = null;
}
