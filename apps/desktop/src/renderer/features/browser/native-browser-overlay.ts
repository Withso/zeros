/** Native WebContentsView children always composite above renderer DOM. Park
 * the live browser while a trusted interactive overlay or toast may cross its
 * rectangle, then reattach the same page when it closes. Tooltips are included
 * because native WebContentsView pixels otherwise cover their renderer portal. */
export const NATIVE_BROWSER_BLOCKING_OVERLAY_SELECTOR =
  '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [role="tooltip"], [data-zeros-native-overlay="popover"][data-state="open"], [data-slot="sheet-content"][data-state="open"], [data-sonner-toast]';

export function hasOpenNativeBrowserBlockingOverlay(root: {
  querySelector(selector: string): unknown;
}): boolean {
  return Boolean(root.querySelector(NATIVE_BROWSER_BLOCKING_OVERLAY_SELECTOR));
}

export interface NativeBrowserOverlayRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

/** Room around an overlay that still counts as covering the page: an opening
 * menu scales up from slightly smaller than its final box. */
export const NATIVE_BROWSER_OVERLAY_COVER_MARGIN_PX = 8;

/** The page freezes only while an overlay may cross it. A menu, tooltip or
 * toast elsewhere in the window leaves the live page attached. An overlay
 * with no box yet, or one placed outside the viewport while its popper
 * measures, counts as covering until it settles. One that nobody sees, such
 * as the open note of a tab that isn't in front, covers nothing. */
export function nativeBrowserOverlayCoversSurface(
  root: {
    querySelectorAll(selector: string): ArrayLike<{
      getBoundingClientRect(): NativeBrowserOverlayRect;
      checkVisibility?(options: { visibilityProperty: boolean }): boolean;
    }>;
  },
  /** A getter measures the page only once an overlay is open, so the
   * observers calling this on every style change force no layout. */
  surface: NativeBrowserOverlayRect | (() => NativeBrowserOverlayRect),
  viewport: { width: number; height: number },
): boolean {
  const overlays = root.querySelectorAll(
    NATIVE_BROWSER_BLOCKING_OVERLAY_SELECTOR,
  );
  if (overlays.length === 0) return false;
  const page = typeof surface === "function" ? surface() : surface;
  for (let index = 0; index < overlays.length; index += 1) {
    const overlay = overlays[index]!;
    if (overlay.checkVisibility?.({ visibilityProperty: true }) === false) continue;
    const rect = overlay.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return true;
    if (
      rect.right <= 0 ||
      rect.bottom <= 0 ||
      rect.left >= viewport.width ||
      rect.top >= viewport.height
    ) {
      return true;
    }
    const margin = NATIVE_BROWSER_OVERLAY_COVER_MARGIN_PX;
    if (
      rect.left - margin < page.right &&
      rect.right + margin > page.left &&
      rect.top - margin < page.bottom &&
      rect.bottom + margin > page.top
    ) {
      return true;
    }
  }
  return false;
}

/** Park synchronously from the shared primitive's pre-open intent. A warm
 * compositor snapshot normally fills the host immediately; if the first
 * capture has not arrived yet, a brief blank is safer than letting untrusted
 * native page pixels cover a trusted menu, tooltip, dialog, or toast. */
export function nativeBrowserOverlayShouldParkSurface(input: {
  overlayOpen: boolean;
}): boolean {
  return input.overlayOpen;
}

interface ImmediateNativeBrowserParkRequest {
  overlayOpening: boolean;
  browserSessionId: string | undefined;
  surfaceId: string;
}

/** Send the native park request in the same event stack as Radix's open
 * callback. Waiting for React's layout-effect cleanup leaves one compositor
 * frame where the WebContentsView can still cover the newly mounted portal.
 * The ordinary serialized cleanup remains as an idempotent fallback. */
export function requestImmediateNativeBrowserSurfacePark(
  input: ImmediateNativeBrowserParkRequest,
  requestPark: (request: {
    browserSessionId: string;
    surfaceId: string;
  }) => boolean,
): boolean {
  if (!input.overlayOpening || !input.browserSessionId) return false;
  return requestPark({
    browserSessionId: input.browserSessionId,
    surfaceId: input.surfaceId,
  });
}

/** IPC handlers can await service startup, so React cleanup and replacement
 * effects must not assume delivery order alone is completion order. This tiny
 * queue guarantees attach → detach → reattach across overlay/tab transitions;
 * a rejected command never poisons later cleanup. */
export class NativeBrowserSurfaceCommandQueue {
  private tail: Promise<void> = Promise.resolve();

  enqueue<T>(command: () => Promise<T>): Promise<T> {
    const run = this.tail.then(command, command);
    this.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}
