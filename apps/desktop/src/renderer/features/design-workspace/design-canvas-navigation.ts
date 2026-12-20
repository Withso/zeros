import { matchesShortcutLetter } from "../../shared/lib/shortcut-letter";
import { hasAsyncCanvasWheel } from "../../platform/runtime";
import {
  designSafeViewportRect,
  designWheelDeltaPixels,
  designWheelZoomFactor,
  zoomDesignViewportAtPoint,
  type DesignViewport,
  type DesignViewportInsets,
  type DesignViewportSize,
} from "./design-canvas-math";

import type { DesignCanvasZoomActions } from "./design-workspace-types";

export type DesignZoomRequest = number | ((currentZoom: number) => number);

export function designCameraShortcut(event: KeyboardEvent) {
  if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
  if (event.shiftKey) {
    if (event.code === "Digit0") return "actual";
    if (event.code === "Digit1") return "fit";
    if (event.code === "Digit2") return "selection";
  } else {
    if (matchesShortcutLetter(event, "v")) return "select";
    if (matchesShortcutLetter(event, "h")) return "hand";
  }
}

export function designCameraActions(
  zoom: (request: DesignZoomRequest) => void,
  targets: Pick<DesignCanvasZoomActions, "zoomToFit" | "zoomToSelection" | "revealFrames">,
): DesignCanvasZoomActions {
  return {
    zoomIn: () => zoom(current => current * 1.2),
    zoomOut: () => zoom(current => current / 1.2),
    zoomTo: zoom,
    ...targets,
  };
}

export function zoomVisibleCanvas(
  current: DesignViewport,
  request: DesignZoomRequest,
  size: DesignViewportSize,
  insets: DesignViewportInsets,
) {
  const safe = designSafeViewportRect(size, insets);
  const zoom = typeof request === "function" ? request(current.zoom) : request;
  return zoomDesignViewportAtPoint(current, zoom, { x: safe.x + safe.width / 2, y: safe.y + safe.height / 2 });
}

export function panDesignViewport(start: DesignViewport, dx: number, dy: number): DesignViewport {
  return { ...start, panX: start.panX + dx, panY: start.panY + dy };
}

export function wheelDesignViewport(
  current: DesignViewport,
  event: WheelEvent,
  size: DesignViewportSize,
  bounds: Pick<DOMRect, "left" | "top">,
): DesignViewport {
  const { ctrlKey, metaKey, deltaY, deltaMode } = event;
  if (ctrlKey || metaKey) {
    const factor = designWheelZoomFactor({ deltaY, deltaMode, ctrlKey, metaKey, pageHeight: size.height });
    return zoomDesignViewportAtPoint(current, current.zoom * factor, {
      x: event.clientX - bounds.left,
      y: event.clientY - bounds.top,
    });
  }
  return panDesignViewport(current,
    -designWheelDeltaPixels(event.deltaX, deltaMode, size.width),
    -designWheelDeltaPixels(deltaY, deltaMode, size.height));
}

/** Native windows disable visual pinch zoom. Claim only the first pan to
 * prevent a parallel scroll sequence, then keep the input path passive. */
export function bindDesignCanvasWheel(
  viewport: HTMLElement,
  blocked: () => boolean,
  handle: (event: WheelEvent, passive: boolean) => void,
) {
  const passive = hasAsyncCanvasWheel();
  const controls = (event: WheelEvent) => event.target instanceof Element &&
    event.target.closest("[data-design-canvas-tools-rail], [data-design-canvas-ask]");
  const claimStart = (event: WheelEvent) => {
    if (controls(event) || blocked()) return;
    if (!event.metaKey && !event.ctrlKey) event.preventDefault();
    viewport.removeEventListener("wheel", claimStart, true);
  };
  const wheel = (event: WheelEvent) => {
    if (controls(event)) return;
    if (!passive) event.preventDefault();
    if (!blocked()) handle(event, passive);
  };
  viewport.addEventListener("wheel", wheel, { passive });
  return {
    arm() {
      if (passive) viewport.addEventListener("wheel", claimStart, { capture: true, passive: false });
    },
    dispose() {
      viewport.removeEventListener("wheel", wheel);
      viewport.removeEventListener("wheel", claimStart, true);
    },
  };
}
