// ──────────────────────────────────────────────────────────
// Sticky tab strip — shared scroll/pin/fade machinery
// ──────────────────────────────────────────────────────────
//
// The DOM half of the sticky-active-tab pattern (the pure math lives in
// workspace-tabs.ts). The chat strip and workbench's two tab rows all use it.
//
// Behavior contract:
//
//   - The strip scrolls horizontally with a hidden scrollbar; the
//     ACTIVE tab is CSS-sticky and pins to whichever edge it reaches.
//   - Overflow fades appear at edges that still hide content. When the
//     active tab pins to an edge, that edge's fade relocates to the
//     tab's inside edge so the pinned pill never fades itself.
//   - Fades are updated synchronously on scroll via direct style
//     writes (no React render) so they stay compositor-synced during
//     a trackpad fling.
//   - Native :hover can stay glued to whatever was under a stationary
//     cursor while the strip scrolls beneath it. Every scroll re-hit-
//     tests the stored pointer position and drives a single explicit
//     `data-hovered` target instead — tabs must style hover off
//     `data-[hovered=true]` (and `group-data-[hovered=true]/…`), not
//     `:hover`.
//   - A `resetKey` change (workspace/folder switch) restarts the strip
//     at the leading edge before paint.
//   - An externally activated tab is revealed by its NATURAL flow slot
//     (scrollIntoView would inspect the sticky visual box and no-op).
//   - A small arrow sits on each edge whose fade shows, ahead of that fade;
//     clicking it reveals the next hidden tab on that side. An up/down mouse
//     wheel over the strip scrolls it sideways, so a mouse alone reaches
//     every tab.
//
// Geometry contract the caller must uphold:
//
//   - Viewport wrapper: `relative overflow-hidden` (STICKY_TAB_VIEWPORT_CLS),
//     no horizontal padding — the fade placement math assumes the
//     wrapper and the scroller share an origin and width.
//   - Scroller (`navRef` + `navProps`): STICKY_TAB_NAV_CLS.
//   - Inner lane: STICKY_TAB_ROW_CLS — `relative` (it is the tabs'
//     offsetParent), `gap-1 px-1` matching TAB_GAP_PX/CONTENT_INSET_PX.
//   - Each tab element: `<tabAttr>="true"`, registered via
//     `registerTab`, and `sticky left-1 right-1 z-20` while active
//     (matching EDGE_INSET_PX) with an opaque active fill.
//   - `<StickyTabStripFades …/>` rendered as the wrapper's last child.

import React, { useCallback, useLayoutEffect, useRef } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";

import { IconButton } from "../shared/ui/primitives/icon-button";

import {
  horizontalOverflow,
  workspaceFadeVisibility as stickyFadeVisibility,
  workspacePinSide as stickyPinSide,
  workspaceScrollLeftForTab as scrollLeftForStickyTab,
} from "./workspace-tabs";

// ── Shared strip classes ─────────────────────────────────

/** The clipping wrapper the fades are positioned against. `shrink` (without
 *  flex-1) lets the lane shrink-wrap its tabs so a trailing "+" control hugs
 *  the last tab until the row fills. */
export const STICKY_TAB_VIEWPORT_CLS =
  "relative h-full min-w-0 shrink overflow-hidden";

export const STICKY_TAB_NAV_CLS =
  "h-full min-w-0 overflow-x-auto overflow-y-hidden [scrollbar-width:none] [&::-webkit-scrollbar]:hidden";

/** The scrollable lane. `relative` makes it the tabs' offsetParent (the
 *  natural-offset math reads sibling offsetLefts in lane coordinates); the
 *  4px gutter and gap match CONTENT_INSET_PX / TAB_GAP_PX below. */
export const STICKY_TAB_ROW_CLS =
  "relative flex h-full w-max items-center gap-1 px-1";

// ── Geometry constants (mirror the strip classes above) ──

/** The lane's px-1 gutter — the first tab's natural offset. */
const CONTENT_INSET_PX = 4;
/** The active tab's sticky inset — keep in sync with `left-1 right-1`. */
const EDGE_INSET_PX = 4;
/** The lane's gap-1 between tabs. */
const TAB_GAP_PX = 4;
/** The w-6 fade gradients rendered by StickyTabStripFades. */
const FADE_WIDTH_PX = 24;
/** The w-5 arrow slot rendered ahead of each edge's fade. */
const ARROW_SLOT_PX = 20;
/** WheelEvent.deltaMode line and page units, in pixels. */
const WHEEL_LINE_PX = 16;

/** The sideways distance an up/down wheel scrolls the strip, or 0 when the
 *  event should keep its native behavior: horizontal trackpad gestures
 *  already scroll, and pinch-zoom (ctrlKey) is not a scroll. */
export function stickyStripWheelDelta(
  event: Pick<WheelEvent, "deltaX" | "deltaY" | "deltaMode" | "ctrlKey">,
  clientWidth: number,
): number {
  if (event.ctrlKey || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return 0;
  const unit =
    event.deltaMode === 1 ? WHEEL_LINE_PX : event.deltaMode === 2 ? clientWidth : 1;
  return event.deltaY * unit;
}

/** Where an arrow click scrolls: far enough to fully reveal the nearest tab
 *  hidden on that side (behind the arrow, its fade or a pinned active tab).
 *  `tabs` are the regular tabs' natural lane offsets in strip order;
 *  `leftCovered`/`rightCovered` are the pixels of the viewport each edge's
 *  arrow, fade and pinned tab cover. */
export function stickyStripStepTarget(args: {
  direction: -1 | 1;
  scrollLeft: number;
  scrollWidth: number;
  clientWidth: number;
  tabs: ReadonlyArray<{ left: number; width: number }>;
  leftCovered: number;
  rightCovered: number;
}): number {
  const { direction, scrollLeft, scrollWidth, clientWidth, tabs } = args;
  const max = Math.max(0, scrollWidth - clientWidth);
  let target: number;
  if (direction > 0) {
    const visibleRight = scrollLeft + clientWidth - args.rightCovered;
    const next = tabs.find((tab) => tab.left + tab.width > visibleRight + 0.5);
    target = next ? next.left + next.width - (clientWidth - args.rightCovered) : max;
  } else {
    const visibleLeft = scrollLeft + args.leftCovered;
    const previous = [...tabs].reverse().find((tab) => tab.left < visibleLeft - 0.5);
    target = previous ? previous.left - args.leftCovered : 0;
  }
  return Math.min(max, Math.max(0, target));
}

function setFadeVisible(fade: HTMLDivElement | null, visible: boolean): void {
  if (!fade) return;
  const opacity = visible ? "1" : "0";
  if (fade.style.opacity !== opacity) fade.style.opacity = opacity;
}

function placeFade(
  fade: HTMLDivElement | null,
  visible: boolean,
  left: number,
): void {
  if (!fade) return;
  const transform = `translate3d(${left}px, 0, 0)`;
  if (fade.style.transform !== transform) fade.style.transform = transform;
  setFadeVisible(fade, visible);
}

/** Arrows are buttons, so a hidden one must also leave the hit test. A shown
 *  one inherits rather than forcing `visible`, which would show it through a
 *  hidden retained workspace layer (the deck's `invisible`). */
function placeArrow(
  arrow: HTMLDivElement | null,
  visible: boolean,
  left: number,
): void {
  if (!arrow) return;
  const transform = `translate3d(${left}px, 0, 0)`;
  if (arrow.style.transform !== transform) arrow.style.transform = transform;
  const visibility = visible ? "inherit" : "hidden";
  if (arrow.style.visibility !== visibility) arrow.style.visibility = visibility;
}

// ── Hook ─────────────────────────────────────────────────

export interface StickyTabStripFadeRefs {
  outerLeft: React.MutableRefObject<HTMLDivElement | null>;
  outerRight: React.MutableRefObject<HTMLDivElement | null>;
  afterPinnedLeft: React.MutableRefObject<HTMLDivElement | null>;
  beforePinnedRight: React.MutableRefObject<HTMLDivElement | null>;
  leftArrow: React.MutableRefObject<HTMLDivElement | null>;
  rightArrow: React.MutableRefObject<HTMLDivElement | null>;
  /** Reveal the next hidden tab on the left (-1) or right (1). */
  step: (direction: -1 | 1) => void;
}

export interface StickyTabStripNavProps {
  onScroll: () => void;
  onPointerEnter: (event: React.PointerEvent<HTMLDivElement>) => void;
  onPointerMove: (event: React.PointerEvent<HTMLDivElement>) => void;
  onPointerLeave: () => void;
  onPointerCancel: () => void;
  onWheelCapture: (event: React.WheelEvent<HTMLDivElement>) => void;
}

export interface StickyTabStrip {
  navRef: React.MutableRefObject<HTMLDivElement | null>;
  /** Attach on the scroller element alongside navRef. */
  navProps: StickyTabStripNavProps;
  /** Register each tab element under its key (call with null on unmount). */
  registerTab: (key: string, node: HTMLDivElement | null) => void;
  /** A registered tab element, e.g. to move focus to it. */
  getTab: (key: string) => HTMLDivElement | null;
  /** Attach to StickyTabStripFades inside the viewport wrapper. */
  fadeRefs: StickyTabStripFadeRefs;
}

export function useStickyTabStrip(args: {
  /** Key of the tab that pins and gets revealed; null disables both (no
   *  selection shown — e.g. the collapsed terminal panel). */
  activeKey: string | null;
  /** Strip identity. A change restarts the scroll at the leading edge before
   *  the reveal effect brings the active tab back into view. */
  resetKey: string;
  /** Re-measures fades and re-reveals the active tab when it changes. */
  tabCount: number;
  /** data-* attribute (set to "true") marking this strip's tab elements. */
  tabAttr: `data-${string}`;
}): StickyTabStrip {
  const { activeKey, resetKey, tabCount, tabAttr } = args;

  const navRef = useRef<HTMLDivElement | null>(null);
  const tabRefs = useRef(new Map<string, HTMLDivElement>());
  const outerLeftFadeRef = useRef<HTMLDivElement | null>(null);
  const outerRightFadeRef = useRef<HTMLDivElement | null>(null);
  const afterPinnedLeftFadeRef = useRef<HTMLDivElement | null>(null);
  const beforePinnedRightFadeRef = useRef<HTMLDivElement | null>(null);
  const leftArrowRef = useRef<HTMLDivElement | null>(null);
  const rightArrowRef = useRef<HTMLDivElement | null>(null);
  /** Viewport pixels the visible arrow, fade and pinned tab cover per edge. */
  const coveredRef = useRef({ left: 0, right: 0 });
  /** Where an in-flight smooth arrow scroll is heading, so a quick second
   *  click steps on from there instead of repeating the first. */
  const stepTargetRef = useRef<number | null>(null);
  const pointerRef = useRef<{ clientX: number; clientY: number } | null>(null);
  const hoveredTabRef = useRef<HTMLElement | null>(null);

  const registerTab = useCallback(
    (key: string, node: HTMLDivElement | null) => {
      if (node) tabRefs.current.set(key, node);
      else tabRefs.current.delete(key);
    },
    [],
  );

  const getTab = useCallback(
    (key: string) => tabRefs.current.get(key) ?? null,
    [],
  );

  /** Chromium reports a sticky tab's clamped offsetLeft. Its preceding
   *  regular tab still exposes the active tab's natural flow position. */
  const naturalOffsetLeft = useCallback(
    (tab: HTMLDivElement): number => {
      let sibling = tab.previousElementSibling;
      while (sibling) {
        if (
          sibling instanceof HTMLElement &&
          sibling.matches(`[${tabAttr}="true"]`)
        ) {
          return sibling.offsetLeft + sibling.offsetWidth + TAB_GAP_PX;
        }
        sibling = sibling.previousElementSibling;
      }
      return CONTENT_INSET_PX;
    },
    [tabAttr],
  );

  const setHoveredTab = useCallback((nextTab: HTMLElement | null) => {
    const currentTab = hoveredTabRef.current;
    if (currentTab === nextTab) return;
    currentTab?.removeAttribute("data-hovered");
    if (nextTab) nextTab.dataset.hovered = "true";
    hoveredTabRef.current = nextTab;
  }, []);

  /** Re-hit-test the stored viewport coordinate on every scroll event so
   *  hover follows the visible tab synchronously, without a React render. */
  const retargetHover = useCallback(() => {
    const nav = navRef.current;
    const pointer = pointerRef.current;
    if (!nav || !pointer) {
      setHoveredTab(null);
      return;
    }

    const navRect = nav.getBoundingClientRect();
    const insideHoverArea =
      pointer.clientX >= navRect.left + EDGE_INSET_PX &&
      pointer.clientX < navRect.right - EDGE_INSET_PX &&
      pointer.clientY >= navRect.top &&
      pointer.clientY < navRect.bottom;
    if (!insideHoverArea) {
      setHoveredTab(null);
      return;
    }

    const hit = document.elementFromPoint(pointer.clientX, pointer.clientY);
    const candidate = hit?.closest(`[${tabAttr}="true"]`) ?? null;
    setHoveredTab(
      candidate instanceof HTMLElement && nav.contains(candidate)
        ? candidate
        : null,
    );
  }, [setHoveredTab, tabAttr]);

  const measureStrip = useCallback(() => {
    const nav = navRef.current;
    if (!nav) return;

    const overflow = horizontalOverflow({
      scrollLeft: nav.scrollLeft,
      scrollWidth: nav.scrollWidth,
      clientWidth: nav.clientWidth,
    });
    const activeTab = activeKey ? tabRefs.current.get(activeKey) : null;
    const activeTabWidth = activeTab?.offsetWidth ?? 0;
    const pinSide = activeTab
      ? stickyPinSide({
          scrollLeft: nav.scrollLeft,
          scrollWidth: nav.scrollWidth,
          clientWidth: nav.clientWidth,
          tabOffsetLeft: naturalOffsetLeft(activeTab),
          tabWidth: activeTabWidth,
          edgeInset: EDGE_INSET_PX,
        })
      : null;
    const fades = stickyFadeVisibility(overflow, pinSide);
    // Each edge's arrow sits at the strip edge, or beside a tab pinned there;
    // its fade follows the arrow.
    const pinnedLeftEdge = EDGE_INSET_PX + activeTabWidth;
    const leftArrowAt = fades.afterPinnedLeft ? pinnedLeftEdge : 0;
    const rightArrowAt = Math.max(
      0,
      nav.clientWidth -
        ARROW_SLOT_PX -
        (fades.beforePinnedRight ? EDGE_INSET_PX + activeTabWidth : 0),
    );
    const leftShown = fades.outerLeft || fades.afterPinnedLeft;
    const rightShown = fades.outerRight || fades.beforePinnedRight;
    coveredRef.current = {
      left: leftShown
        ? leftArrowAt + ARROW_SLOT_PX + FADE_WIDTH_PX
        : pinSide === "left" ? pinnedLeftEdge : 0,
      right: rightShown
        ? nav.clientWidth - rightArrowAt + FADE_WIDTH_PX
        : pinSide === "right" ? EDGE_INSET_PX + activeTabWidth : 0,
    };
    const stepTarget = stepTargetRef.current;
    if (stepTarget !== null && Math.abs(nav.scrollLeft - stepTarget) < 1) {
      stepTargetRef.current = null;
    }

    placeFade(outerLeftFadeRef.current, fades.outerLeft, ARROW_SLOT_PX);
    placeFade(outerRightFadeRef.current, fades.outerRight, -ARROW_SLOT_PX);
    placeFade(
      afterPinnedLeftFadeRef.current,
      fades.afterPinnedLeft,
      pinnedLeftEdge + ARROW_SLOT_PX,
    );
    placeFade(
      beforePinnedRightFadeRef.current,
      fades.beforePinnedRight,
      Math.max(0, rightArrowAt - FADE_WIDTH_PX),
    );
    placeArrow(leftArrowRef.current, leftShown, leftArrowAt);
    placeArrow(rightArrowRef.current, rightShown, rightArrowAt);
  }, [activeKey, naturalOffsetLeft]);

  const step = useCallback(
    (direction: -1 | 1) => {
      const nav = navRef.current;
      if (!nav) return;
      const activeTab = activeKey ? tabRefs.current.get(activeKey) : null;
      // DOM order is strip order; the sticky active tab reports a clamped
      // offset, so it is left out.
      const tabs = Array.from(
        nav.querySelectorAll<HTMLElement>(`[${tabAttr}="true"]`),
      )
        .filter((tab) => tab !== activeTab)
        .map((tab) => ({ left: tab.offsetLeft, width: tab.offsetWidth }));
      const from = stepTargetRef.current ?? nav.scrollLeft;
      const target = stickyStripStepTarget({
        direction,
        scrollLeft: from,
        scrollWidth: nav.scrollWidth,
        clientWidth: nav.clientWidth,
        tabs,
        leftCovered: coveredRef.current.left,
        rightCovered: coveredRef.current.right,
      });
      if (Math.abs(target - nav.scrollLeft) < 1) return;
      const smooth = !window.matchMedia?.("(prefers-reduced-motion: reduce)")
        .matches;
      if (smooth && typeof nav.scrollTo === "function") {
        stepTargetRef.current = target;
        nav.scrollTo({ left: target, behavior: "smooth" });
      } else {
        nav.scrollLeft = target;
      }
    },
    [activeKey, tabAttr],
  );

  const syncStrip = useCallback(() => {
    measureStrip();
    retargetHover();
  }, [measureStrip, retargetHover]);

  const handlePointer = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (event.pointerType === "touch") {
        pointerRef.current = null;
        setHoveredTab(null);
        return;
      }
      pointerRef.current = { clientX: event.clientX, clientY: event.clientY };
      retargetHover();
    },
    [retargetHover, setHoveredTab],
  );

  /** Wheel/trackpad events carry viewport coordinates and can be the first
   *  input observed when the pointer was already resting over the strip. */
  const handleWheel = useCallback(
    (event: React.WheelEvent<HTMLDivElement>) => {
      pointerRef.current = { clientX: event.clientX, clientY: event.clientY };
      retargetHover();
    },
    [retargetHover],
  );

  const clearPointer = useCallback(() => {
    pointerRef.current = null;
    setHoveredTab(null);
  }, [setHoveredTab]);

  // Each resetKey owns an independent logical tab list. Start a newly shown
  // one at the leading edge before the reveal effect below runs (layout
  // effects run in declaration order).
  useLayoutEffect(() => {
    if (navRef.current) navRef.current.scrollLeft = 0;
  }, [resetKey]);

  // Track responsive viewport changes and content-width changes (renames,
  // badge/glyph swaps, newly-created or closed tabs).
  useLayoutEffect(() => {
    const nav = navRef.current;
    if (!nav) return;
    syncStrip();
    const frame = window.requestAnimationFrame(syncStrip);
    const observer =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(syncStrip);
    observer?.observe(nav);
    if (nav.firstElementChild) observer?.observe(nav.firstElementChild);
    window.addEventListener("resize", syncStrip);
    return () => {
      window.cancelAnimationFrame(frame);
      observer?.disconnect();
      window.removeEventListener("resize", syncStrip);
    };
  }, [resetKey, tabCount, syncStrip]);

  // An up/down mouse wheel scrolls the strip sideways, over the tabs and over
  // the arrows. Native and non-passive so the page behind does not also
  // scroll; sideways trackpad gestures keep their native scrolling.
  useLayoutEffect(() => {
    const nav = navRef.current;
    if (!nav) return;
    const targets = [nav, leftArrowRef.current, rightArrowRef.current].filter(
      (node): node is HTMLDivElement => node !== null,
    );
    const onWheel = (event: WheelEvent) => {
      stepTargetRef.current = null;
      if (nav.scrollWidth <= nav.clientWidth) return;
      const delta =
        stickyStripWheelDelta(event, nav.clientWidth) ||
        (event.currentTarget === nav || event.ctrlKey ? 0 : event.deltaX);
      if (!delta) return;
      event.preventDefault();
      nav.scrollLeft += delta;
    };
    for (const target of targets) {
      target.addEventListener("wheel", onWheel, { passive: false });
    }
    return () => {
      for (const target of targets) target.removeEventListener("wheel", onWheel);
    };
  }, [resetKey, tabCount]);

  // Reveal an externally selected/new tab by its NATURAL flow slot.
  // scrollIntoView sees the sticky visual box and can incorrectly no-op.
  useLayoutEffect(() => {
    if (!activeKey) return;
    const nav = navRef.current;
    const activeTab = tabRefs.current.get(activeKey);
    if (!nav || !activeTab) return;
    const targetScrollLeft = scrollLeftForStickyTab({
      scrollLeft: nav.scrollLeft,
      scrollWidth: nav.scrollWidth,
      clientWidth: nav.clientWidth,
      tabOffsetLeft: naturalOffsetLeft(activeTab),
      tabWidth: activeTab.offsetWidth,
      edgeInset: CONTENT_INSET_PX,
    });
    if (Math.abs(nav.scrollLeft - targetScrollLeft) > 0.5) {
      nav.scrollLeft = targetScrollLeft;
    }
    syncStrip();
  }, [activeKey, resetKey, tabCount, naturalOffsetLeft, syncStrip]);

  return {
    navRef,
    navProps: {
      onScroll: syncStrip,
      onPointerEnter: handlePointer,
      onPointerMove: handlePointer,
      onPointerLeave: clearPointer,
      onPointerCancel: clearPointer,
      onWheelCapture: handleWheel,
    },
    registerTab,
    getTab,
    fadeRefs: {
      outerLeft: outerLeftFadeRef,
      outerRight: outerRightFadeRef,
      afterPinnedLeft: afterPinnedLeftFadeRef,
      beforePinnedRight: beforePinnedRightFadeRef,
      leftArrow: leftArrowRef,
      rightArrow: rightArrowRef,
      step,
    },
  };
}

// ── Fades + gutters overlay ──────────────────────────────

/** The four fades, two solid gutters and two arrows, rendered as the LAST
 *  children of the viewport wrapper. The active tab (z-20) sits above the
 *  fades (z-10); when pinned, its edge fade relocates beside the tab. The
 *  solid four-pixel gutters preserve the lane's edge spacing while
 *  preventing scrolled labels from leaking through it. Each arrow, on the
 *  strip's surface, sits ahead of its edge's fade and shows only with it;
 *  gutters and arrows share one z-30 layer above the tabs.
 *  Workbench rows sit on bg1; the chat strip passes its pane fill. */
export function StickyTabStripFades({
  fades,
  fromClass = "from-bg1",
  surfaceClass = "bg-bg1",
}: {
  fades: StickyTabStripFadeRefs;
  fromClass?: string;
  surfaceClass?: string;
}) {
  return (
    <>
      <div
        ref={fades.outerLeft}
        className={`${fromClass} pointer-events-none absolute inset-y-0 left-0 z-10 w-6 bg-gradient-to-r to-transparent opacity-0 will-change-transform`}
        aria-hidden="true"
      />
      <div
        ref={fades.outerRight}
        className={`${fromClass} pointer-events-none absolute inset-y-0 right-0 z-10 w-6 bg-gradient-to-l to-transparent opacity-0 will-change-transform`}
        aria-hidden="true"
      />
      <div
        ref={fades.afterPinnedLeft}
        className={`${fromClass} pointer-events-none absolute inset-y-0 left-0 z-10 w-6 bg-gradient-to-r to-transparent opacity-0 will-change-transform`}
        aria-hidden="true"
      />
      <div
        ref={fades.beforePinnedRight}
        className={`${fromClass} pointer-events-none absolute inset-y-0 left-0 z-10 w-6 bg-gradient-to-l to-transparent opacity-0 will-change-transform`}
        aria-hidden="true"
      />
      {/* One layer over the tabs: the gutters, then the arrows above them. */}
      <div className="pointer-events-none absolute inset-0 z-30">
        <div
          className={`${surfaceClass} absolute inset-y-0 left-0 w-1`}
          aria-hidden="true"
        />
        <div
          className={`${surfaceClass} absolute inset-y-0 right-0 w-1`}
          aria-hidden="true"
        />
        <StripArrow slot={fades.leftArrow} surfaceClass={surfaceClass} label="Scroll tabs left" onStep={() => fades.step(-1)}>
          <ChevronLeft />
        </StripArrow>
        <StripArrow slot={fades.rightArrow} surfaceClass={surfaceClass} label="Scroll tabs right" onStep={() => fades.step(1)}>
          <ChevronRight />
        </StripArrow>
      </div>
    </>
  );
}

/** A pointer affordance: keyboard users already move along with the tab keys,
 *  so the arrow takes no tab stop and a click leaves focus where it was. */
function StripArrow({
  slot,
  surfaceClass,
  label,
  onStep,
  children,
}: {
  slot: React.MutableRefObject<HTMLDivElement | null>;
  surfaceClass: string;
  label: string;
  onStep: () => void;
  children: React.ReactNode;
}) {
  return (
    <div
      ref={slot}
      className={`${surfaceClass} invisible absolute inset-y-0 left-0 flex w-5 items-center justify-center will-change-transform`}
      data-tab-strip-arrow=""
    >
      <IconButton
        size="inline"
        label={label}
        tabIndex={-1}
        className="pointer-events-auto"
        onMouseDown={(event) => event.preventDefault()}
        onClick={onStep}
      >
        {children}
      </IconButton>
    </div>
  );
}
