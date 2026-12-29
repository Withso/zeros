import { DESIGN_VIEWPORT_NO_INSETS, type DesignViewportInsets } from "./design-canvas-math";

/** Rendered bounds of floating chrome, or null while it is put away
 * (`display: none` leaves an element without client rects). */
function visibleChromeRect(element: Element | null | undefined): DOMRect | null {
  if (!element || element.getClientRects().length === 0) return null;
  const rect = element.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0 ? rect : null;
}

/** The full panel at the side of a Design surface, open or put away. */
export const designFullPanelOf = (surface: Element | null | undefined): HTMLElement | null =>
  surface?.querySelector<HTMLElement>("[data-design-floating-panel]:not([data-design-card])") ?? null;

/** The canvas edges floating chrome covers, read only when the camera moves
 * on purpose (fit, reveal, zoom about the centre): the directory pill along
 * the top, the properties panel or the warnings on the right, the tools along
 * the bottom, and the page's Layers on the left, unless a person moved it. */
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
  const panel = visibleChromeRect(designFullPanelOf(surface)) ?? visibleChromeRect(surface?.querySelector('[data-design-card="warnings"]'));
  const layers = visibleChromeRect(
    surface?.querySelector('[data-design-card="layers"][data-design-card-page]:not([data-moved])'),
  );
  return {
    top: pill ? Math.max(0, pill.bottom - bounds.top) : 0,
    left: layers ? Math.max(0, layers.right - bounds.left) : 0,
    right: panel ? Math.max(0, bounds.right - panel.left) : 0,
    bottom: tools ? Math.max(0, bounds.bottom - tools.top) : 0,
  };
}

/** A fit leaves room for the Layers card at a frame's left side as well. */
export function measureDesignFitInsets(viewport: HTMLElement | null): DesignViewportInsets {
  const insets = measureDesignCanvasInsets(viewport);
  const card = visibleChromeRect(
    viewport?.closest("[data-design-workspace-surface]")?.querySelector('[data-design-card="layers"]:not([data-moved])'),
  );
  return card && !insets.left ? { ...insets, left: card.width } : insets;
}
