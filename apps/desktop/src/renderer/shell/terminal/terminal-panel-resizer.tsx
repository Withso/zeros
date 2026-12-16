// ──────────────────────────────────────────────────────────
// Terminal Panel Resizer — workbench / terminal panel horizontal seam
// ──────────────────────────────────────────────────────────
//
// Restores the complete interaction model of the former terminal panel seam: live
// pointer-captured resizing, pixel floors for both rows, drag-to-collapse,
// dragging open from collapsed, persisted percentages, click-vs-drag
// protection, window-level release fallbacks, and double-click centering.

import React, {
  useCallback,
  useLayoutEffect,
  useRef,
  type RefObject,
} from "react";

import { useResizeHint } from "../use-resize-hint";
import { beginContinuousLayoutResize } from "./continuous-layout-resize";
import {
  TERMINAL_PANEL_DEFAULT_PCT,
  TERMINAL_PANEL_HEIGHT_VAR,
  TERMINAL_PANEL_MAX_OFFSET_PX,
  TERMINAL_PANEL_MAX_PCT,
  TERMINAL_PANEL_MIN_PCT,
  TERMINAL_PANEL_MIN_PX,
  WORKBENCH_CONTENT_MIN_PX,
  selectTerminalPanelLayout,
  useTerminalPanelLayoutStore,
} from "./terminal-panel-layout";
import { SeamLine } from "../seam-line";

// Re-exported for the existing call sites/tests that reach for the seam
// geometry through the resizer; the constants themselves now live in the
// leaf layout module so the panel's CSS can be built from them too.
export {
  TERMINAL_PANEL_HEIGHT_VAR,
  TERMINAL_PANEL_MIN_PX,
  WORKBENCH_CONTENT_MIN_PX,
};

const PANEL_SELECTOR = "[data-terminal-panel]";

const COLLAPSE_THRESHOLD_PX = 56;
const DRAG_THRESHOLD_PX = 3;
export const TERMINAL_PANEL_DOUBLE_CLICK_MS = 400;
export const TERMINAL_PANEL_DOUBLE_CLICK_SLOP_PX = 6;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/** Keep the direct drag-time basis subject to the same live pixel floors as
 * the class-owned committed basis. The percentage comes from pointer-down
 * geometry, while CSS re-evaluates these bounds if the container changes. */
export function terminalPanelFlexBasisForPct(heightPct: number): string {
  return `clamp(${TERMINAL_PANEL_MIN_PX}px, ${heightPct}%, calc(100% - ${TERMINAL_PANEL_MAX_OFFSET_PX}px))`;
}

/** Pure drag geometry, exported so the two row floors stay regression-tested. */
export function terminalPanelPctForPointer({
  containerHeight,
  containerBottom,
  clientY,
}: {
  containerHeight: number;
  containerBottom: number;
  clientY: number;
}): number {
  if (containerHeight <= 0) return TERMINAL_PANEL_DEFAULT_PCT;
  const maxPanelPx = Math.max(
    TERMINAL_PANEL_MIN_PX,
    containerHeight - TERMINAL_PANEL_MAX_OFFSET_PX,
  );
  const panelPx = clamp(
    containerBottom - clientY,
    TERMINAL_PANEL_MIN_PX,
    maxPanelPx,
  );
  return clamp(
    (panelPx / containerHeight) * 100,
    TERMINAL_PANEL_MIN_PCT,
    TERMINAL_PANEL_MAX_PCT,
  );
}

export function isTerminalPanelDoubleClick(
  previous: { at: number; y: number },
  current: { at: number; y: number },
): boolean {
  return (
    current.at - previous.at < TERMINAL_PANEL_DOUBLE_CLICK_MS &&
    current.at >= previous.at &&
    Math.abs(current.y - previous.y) < TERMINAL_PANEL_DOUBLE_CLICK_SLOP_PX
  );
}

/** Publish the committed height onto the panel element. Live drag frames use
 *  a direct `flex-basis`; the inherited variable is updated once on release.
 *
 *  Two deliberate choices, each fixing a real defect:
 *
 *  • The panel, not workbench. This confines committed-height invalidation to
 *    the panel, while the direct live property confines each drag-frame style
 *    change to the flex item itself.
 *
 *  • A layout effect, not React's `style` prop. React only rewrites style it
 *    owns when its own previous style object differs. Dragging the panel open
 *    from collapsed flips `expanded`, and that re-render would rewrite a
 *    React-owned variable with the pre-drag stored percentage — yanking the
 *    panel off the pointer for a frame. An unchanged `heightPct` doesn't
 *    re-run this effect, so the live drag is never clobbered. */
function useApplyTerminalPanelHeight(
  containerRef: RefObject<HTMLDivElement | null>,
  seamRef: RefObject<HTMLDivElement | null>,
  scope: string,
): void {
  const heightPct = useTerminalPanelLayoutStore(
    (state) => selectTerminalPanelLayout(state, scope).heightPct,
  );
  useLayoutEffect(() => {
    // The panel is found beside the resizer's own seam: React attaches a
    // parent's ref only after its children's layout effects, so a container
    // that mounted in this same commit is still null here.
    const scope = seamRef.current?.parentElement ?? containerRef.current;
    scope
      ?.querySelector<HTMLElement>(PANEL_SELECTOR)
      ?.style.setProperty(TERMINAL_PANEL_HEIGHT_VAR, `${heightPct}%`);
  }, [containerRef, seamRef, heightPct, scope]);
}

interface TerminalPanelResizerProps {
  containerRef: RefObject<HTMLDivElement | null>;
  scope: string;
}

export function TerminalPanelResizer({
  containerRef,
  scope,
}: TerminalPanelResizerProps) {
  const setExpanded = useTerminalPanelLayoutStore((state) => state.setExpanded);
  const setHeightPct = useTerminalPanelLayoutStore(
    (state) => state.setHeightPct,
  );
  const reset = useTerminalPanelLayoutStore((state) => state.reset);
  const lastPctRef = useRef(TERMINAL_PANEL_DEFAULT_PCT);
  const lastDownRef = useRef({ at: 0, y: 0 });
  const seamRef = useRef<HTMLDivElement | null>(null);
  const cancelResizeRef = useRef<(() => void) | null>(null);
  useLayoutEffect(() => () => {
    cancelResizeRef.current?.();
    lastDownRef.current = { at: 0, y: 0 };
  }, [scope]);
  useApplyTerminalPanelHeight(containerRef, seamRef, scope);

  const openAtCenter = useCallback(() => {
    reset(scope);
  }, [reset, scope]);

  const onResizePointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const container = containerRef.current;
      if (!container || !event.isPrimary || event.button !== 0) return;
      event.preventDefault();
      cancelResizeRef.current?.();

      const currentDown = { at: Date.now(), y: event.clientY };
      const doubleClick = isTerminalPanelDoubleClick(
        lastDownRef.current,
        currentDown,
      );
      lastDownRef.current = doubleClick ? { at: 0, y: 0 } : currentDown;
      if (doubleClick) {
        try {
          window.getSelection()?.removeAllRanges();
        } catch {
          // Selection API is optional in tests / non-browser runtimes.
        }
        openAtCenter();
        return;
      }

      const handle = event.currentTarget;
      const pointerId = event.pointerId;
      const panel = container.querySelector<HTMLElement>(PANEL_SELECTOR);
      try {
        handle.setPointerCapture(pointerId);
      } catch {
        // Window listeners below still finish the gesture if capture fails.
      }

      const rect = container.getBoundingClientRect();
      const containerHeight = rect.height;
      const containerBottom = rect.bottom;
      const finishContinuousResize = beginContinuousLayoutResize();

      const layout = selectTerminalPanelLayout(useTerminalPanelLayoutStore.getState(), scope);
      lastPctRef.current = layout.heightPct;
      let expandedNow = layout.expanded;
      const startClientY = event.clientY;
      let lastClientY = event.clientY;
      let rafId: number | null = null;
      let finished = false;
      let collapseIntent = false;
      let moved = false;

      const apply = () => {
        rafId = null;
        if (containerHeight <= 0) return;
        const rawPanelPx = containerBottom - lastClientY;
        if (rawPanelPx < TERMINAL_PANEL_MIN_PX - COLLAPSE_THRESHOLD_PX) {
          collapseIntent = true;
          if (panel && expandedNow) panel.style.opacity = "0.55";
          return;
        }

        collapseIntent = false;
        if (panel) panel.style.opacity = "";
        if (!expandedNow) {
          setExpanded(true, scope);
          expandedNow = true;
        }
        const pct = terminalPanelPctForPointer({
          containerHeight,
          containerBottom,
          clientY: lastClientY,
        });
        lastPctRef.current = pct;
        // `--zeros-terminal-panel-height` inherits through the full xterm DOM.
        // A direct standard property invalidates only this flex item; retaining
        // the CSS clamp also keeps both row floors live if the container size
        // changes before pointer release.
        panel?.style.setProperty(
          "flex-basis",
          terminalPanelFlexBasisForPct(pct),
        );
      };

      const onMove = (moveEvent: PointerEvent) => {
        if (finished) return;
        lastClientY = moveEvent.clientY;
        if (
          !moved &&
          Math.abs(moveEvent.clientY - startClientY) > DRAG_THRESHOLD_PX
        )
          moved = true;
        if (!moved) return;
        if (rafId !== null) return;
        rafId = requestAnimationFrame(apply);
      };

      const finishDrag = (commit: boolean) => {
        if (finished) return;
        finished = true;
        cancelResizeRef.current = null;
        handle.removeEventListener("pointermove", onMove);
        handle.removeEventListener("pointerup", finish);
        handle.removeEventListener("pointercancel", finish);
        handle.removeEventListener("lostpointercapture", finish);
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", finish);
        window.removeEventListener("pointercancel", finish);
        window.removeEventListener("blur", finish);
        if (rafId !== null) {
          // Do not drop the freshest pointer position when pointerup beats the
          // scheduled frame; it may be the frame that crossed the collapse
          // threshold or reached the user's final height.
          cancelAnimationFrame(rafId);
          rafId = null;
          if (commit) apply();
        }
        document.body.style.cursor = "";
        document.body.style.userSelect = "";
        if (panel) {
          panel.style.opacity = "";
        }
        try {
          if (handle.hasPointerCapture(pointerId))
            handle.releasePointerCapture(pointerId);
        } catch {
          // The pointer may already have been released by the browser.
        }

        if (!commit) {
          panel?.style.removeProperty("flex-basis");
          finishContinuousResize();
          return;
        }
        const committed =
          selectTerminalPanelLayout(useTerminalPanelLayoutStore.getState(), scope).heightPct;
        // Publish the persisted custom property once, then reveal the class-
        // owned clamp by dropping the temporary inline flex-basis. The live and
        // committed values match exactly, so release has no correction frame.
        if (expandedNow && collapseIntent) {
          panel?.style.setProperty(TERMINAL_PANEL_HEIGHT_VAR, `${committed}%`);
          panel?.style.removeProperty("flex-basis");
          setExpanded(false, scope);
        } else if (expandedNow && moved) {
          panel?.style.setProperty(
            TERMINAL_PANEL_HEIGHT_VAR,
            `${lastPctRef.current}%`,
          );
          panel?.style.removeProperty("flex-basis");
          setHeightPct(lastPctRef.current, scope);
        } else if (expandedNow) {
          panel?.style.removeProperty("flex-basis");
        }
        finishContinuousResize();
      };
      const finish = () => finishDrag(true);
      cancelResizeRef.current = () => finishDrag(false);

      document.body.style.cursor = "ns-resize";
      document.body.style.userSelect = "none";
      handle.addEventListener("pointermove", onMove);
      handle.addEventListener("pointerup", finish);
      handle.addEventListener("pointercancel", finish);
      handle.addEventListener("lostpointercapture", finish);
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", finish);
      window.addEventListener("pointercancel", finish);
      window.addEventListener("blur", finish);
    },
    [containerRef, openAtCenter, scope, setExpanded, setHeightPct],
  );

  const onDoubleClick = useCallback(
    (event: React.MouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      try {
        window.getSelection()?.removeAllRanges();
      } catch {
        // Selection API is optional.
      }
      openAtCenter();
    },
    [openAtCenter],
  );

  const { hintHandlers, hint } = useResizeHint(
    "Drag to resize · Double-click to center",
  );

  return (
    <div ref={seamRef} className="bg-border1 relative h-px shrink-0">
      {/* Invisible grab strip — the resize cursor + the idle "Drag to resize"
          hint above the pointer are the only affordances. */}
      <div
        role="separator"
        aria-orientation="horizontal"
        aria-label="Resize terminal panel"
        className="group/seam absolute inset-x-0 -inset-y-[7px] z-20 cursor-ns-resize select-none"
        onPointerDown={onResizePointerDown}
        onMouseDown={(event) => event.preventDefault()}
        onDoubleClick={onDoubleClick}
        {...hintHandlers}
      >
        <SeamLine orientation="horizontal" className="inset-x-0 top-[7px]" />
      </div>
      {hint}
    </div>
  );
}
