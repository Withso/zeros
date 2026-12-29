// ──────────────────────────────────────────────────────────
// useHomeSidebarResizeDrag — the app sidebar seam drag gesture
// ──────────────────────────────────────────────────────────
//
// A pointer-captured drag for the AppSidebar's right-edge seam. Mirrors the
// workbench sidebar seam (use-sidebar-drag.ts): geometry is resolved once at
// pointer-down (the captured pointer means the rail can't move mid-drag), the
// live width is written straight to the element's inline style per rAF tick
// (no React re-render per pointer move), and ONE store commit (persist +
// broadcast) fires on release. The rail's left edge is fixed (leftmost of the
// window), so width is simply `pointerX − railLeft`, pixel-clamped.

import { useCallback, useLayoutEffect, useRef } from "react";

import { appSidebarDragBounds } from "./app-sidebar-width";
import { beginContinuousLayoutResize } from "./terminal/continuous-layout-resize";
import { setHomeSidebarWidth } from "./home-sidebar-width";

// Past this much horizontal travel the gesture counts as a DRAG (commits a
// width); anything less is a click and must not persist a stale value.
const DRAG_THRESHOLD_PX = 3;

/** The newest drag owns the segment's easing: a later drag that starts before
 *  an earlier one restored it must not have it switched back on mid-drag. */
let easingOwner: object | null = null;

/** Pointer-down handler for the rail seam. `railRef` is the rail wrapper whose
 *  left edge anchors the drag and whose inline width the live drag writes.
 *  `onResizingChange` toggles the handle's active affordance (fires once when a
 *  real drag begins, and again on release). `minPx` is the column's live floor
 *  (wider while the resource summary shows) and `widthCss` its current CSS
 *  width, which the column and the title bar segment above it
 *  (`[data-window-controls]`, rail + sidebar wide) get back on release. The
 *  segment follows the drag. */
export function useHomeSidebarResizeDrag(
  railRef: React.RefObject<HTMLDivElement | null>,
  onResizingChange: ((resizing: boolean) => void) | undefined,
  minPx: number,
  railPx: number,
  widthCss: string,
): (e: React.PointerEvent<HTMLDivElement>) => void {
  // Read on release: the floor can change mid-drag (the resource summary).
  const widthCssRef = useRef(widthCss);
  useLayoutEffect(() => {
    widthCssRef.current = widthCss;
  }, [widthCss]);
  return useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const railEl = railRef.current;
      if (!railEl) return;
      // Primary button only. A right- or middle-click otherwise opened a
      // capture-backed drag that kept running under the context menu, and its
      // pointerup never arrived — leaving the body cursor locked to ew-resize.
      if (!e.isPrimary || e.button !== 0) return;
      e.preventDefault();
      const handle = e.currentTarget;
      const pointerId = e.pointerId;
      try {
        handle.setPointerCapture(pointerId);
      } catch {
        /* capture occasionally fails — proceed without it */
      }

      const left = railEl.getBoundingClientRect().left;
      // Bounds match the column's CSS clamp: a drag past them used to show a
      // width the column then dropped on release, so it snapped back.
      const bounds = appSidebarDragBounds(minPx, window.innerWidth);
      const segment = document.querySelector<HTMLElement>("[data-window-controls]");
      // The segment eases its width when the sidebar folds; a drag moves it
      // with the pointer instead.
      const easing = {};
      easingOwner = easing;
      if (segment) segment.style.transition = "none";
      const startClientX = e.clientX;
      let lastClientX = e.clientX;
      let lastWidth: number | null = null;
      let rafId: number | null = null;
      let isFinished = false;
      // Click-vs-drag gate: only a real drag commits a width on release.
      let moved = false;
      // Join the shared gesture: moving the rail resizes columns 2 + 3, so
      // hidden retained layers must be pinned and xterm fits deferred exactly
      // like the column seam (resize-gesture-freeze.ts / fit schedulers).
      const finishContinuousResize = beginContinuousLayoutResize();

      const apply = () => {
        rafId = null;
        const next = Math.round(Math.min(Math.max(lastClientX - left, bounds.min), bounds.max));
        lastWidth = next;
        railEl.style.width = `${next}px`;
        if (segment) segment.style.minWidth = `${railPx + next}px`;
      };

      const onMove = (ev: PointerEvent) => {
        if (isFinished) return;
        lastClientX = ev.clientX;
        if (!moved && Math.abs(ev.clientX - startClientX) > DRAG_THRESHOLD_PX) {
          moved = true;
          onResizingChange?.(true);
        }
        if (rafId !== null) return; // coalesce bursts into one paint
        rafId = requestAnimationFrame(apply);
      };

      const finish = () => {
        if (isFinished) return;
        isFinished = true;
        handle.removeEventListener("pointermove", onMove);
        handle.removeEventListener("pointerup", finish);
        handle.removeEventListener("pointercancel", finish);
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", finish);
        window.removeEventListener("pointercancel", finish);
        window.removeEventListener("blur", finish);
        // pointerup can beat the scheduled paint — flush the freshest clientX
        // so a quick drag isn't dropped or committed one frame behind.
        if (rafId !== null) {
          cancelAnimationFrame(rafId);
          apply();
          rafId = null;
        }
        document.body.style.cursor = "";
        document.body.style.userSelect = "";
        try {
          if (handle.hasPointerCapture(pointerId)) {
            handle.releasePointerCapture(pointerId);
          }
        } catch {
          /* already released */
        }
        // Hand the styles back as React last rendered them, then commit only
        // a real drag. React writes the committed clamp before the next paint
        // (pointerup is a discrete event), and the column keeps following
        // window resizes.
        railEl.style.width = widthCssRef.current;
        if (segment) segment.style.minWidth = `calc(${railPx}px + ${widthCssRef.current})`;
        if (moved && lastWidth != null && bounds.min < bounds.max) setHomeSidebarWidth(lastWidth);
        // Back to easing once the committed width has painted.
        if (segment) {
          requestAnimationFrame(() => requestAnimationFrame(() => {
            if (easingOwner !== easing) return;
            easingOwner = null;
            segment.style.removeProperty("transition");
          }));
        }
        onResizingChange?.(false);
        finishContinuousResize();
      };

      // Lock the cursor + suppress text selection window-wide so the pointer
      // doesn't flicker over the rail mid-drag.
      document.body.style.cursor = "ew-resize";
      document.body.style.userSelect = "none";

      handle.addEventListener("pointermove", onMove);
      handle.addEventListener("pointerup", finish);
      handle.addEventListener("pointercancel", finish);
      // Window-level fallbacks — if capture is dropped (focus loss / devtools),
      // these still end the drag.
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", finish);
      window.addEventListener("pointercancel", finish);
      window.addEventListener("blur", finish);
    },
    [railRef, onResizingChange, minPx, railPx],
  );
}
