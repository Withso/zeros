import { DESIGN_VIEWPORT_NO_INSETS, type DesignViewportInsets } from "./design-canvas-math";

/** Rendered bounds of floating chrome, or null while it is put away
 * (`display: none` leaves an element without client rects). */
function visibleChromeRect(element: Element | null | undefined): DOMRect | null {
  if (!element || element.getClientRects().length === 0) return null;
  const rect = element.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0 ? rect : null;
}

/** The canvas edges floating chrome covers, read only when the camera moves
 * on purpose (fit, reveal, zoom about the centre): the directory pill along
 * the top, the properties panel on the right, and the tools along the
 * bottom. */
export function measureDesignCanvasInsets(
  viewport: HTMLElement | null,
): DesignViewportInsets {
  if (!viewport) return DESIGN_VIEWPORT_NO_INSETS;
  const bounds = viewport.getBoundingClientRect();
  if (bounds.width <= 0 || bounds.height <= 0) return DESIGN_VIEWPORT_NO_INSETS;
  const surface = viewport.closest("[data-design-workspace-surface]");
  const pill = visibleChromeRect(
    surface?.querySelector("[data-design-directory-header]"),
  );
  const tools = visibleChromeRect(
    viewport.querySelector('[data-design-canvas-tools-rail] [role="toolbar"]'),
  );
  const panel = visibleChromeRect(
    surface?.querySelector("[data-design-floating-panel]"),
  );
  return {
    top: pill ? Math.max(0, pill.bottom - bounds.top) : 0,
    left: 0,
    right: panel ? Math.max(0, bounds.right - panel.left) : 0,
    bottom: tools ? Math.max(0, bounds.bottom - tools.top) : 0,
  };
}
