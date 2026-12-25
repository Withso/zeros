import { useLayoutEffect, useRef, type ReactNode, type RefObject } from "react";

import { getLastInputModality } from "../../shared/ui/overlay-focus";
import { popoverBoundaryProps } from "../../shared/ui/popover-boundary";
import { IconButton, PanelHeader, PanelHeaderActions, PanelHeaderTitle, Tooltip } from "../../shared/ui/primitives";
import { measureDesignCanvasInsets } from "./design-canvas-insets";
import type { DesignCanvasRect } from "./design-canvas-math";
import { designLayersTabIds } from "./design-floating-panel";
import { X } from "./design-icons";
import { designBoundsOf, designRoomForLayers, placeDesignLayersCard } from "./design-selection-placement";
import { observeDesignSelectionRest } from "./design-selection-rest";
import type { DesignCanvasZoomActions } from "./design-workspace-types";
import {
  closeDesignLayersCard, setDesignLayersCardOutOfView, useDesignLayersCard, useOpenDesignLayersCard, type DesignLayersCardState,
} from "./state/design-layers-card";
import { designWorkspaceView, useDesignWorkspaceUiStore } from "./state/design-workspace-ui";

const EDGE = 8;
/** The head and about 14 lines. A page's list may take the whole height. */
const FRAME_CARD_HEIGHT = 440;
/** With less canvas than this left over, the card and the panel take turns. */
const MIN_CANVAS_WIDTH = 120;

/** No motion for a key, or for people who asked for less of it. */
const movesAtOnce = () => getLastInputModality() === "keyboard" ||
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Openings the canvas already made room for. */
const settledIn = new WeakSet<DesignLayersCardState>();

/** The card stands in the Design surface beside the canvas element, which so
 * never takes its presses, keys or scrolling. Both are found from the card: a
 * ref of the surface is set only after the card's first effects. */
const canvasBeside = (element: Element | null): HTMLElement | null =>
  element?.closest("[data-design-workspace-surface]")?.querySelector<HTMLElement>("[data-design-canvas-viewport]") ?? null;

interface DesignLayersCardProps {
  workspaceId: string;
  active: boolean;
  zoomActionsRef: RefObject<DesignCanvasZoomActions | null>;
  /** Where a frame is, for one too far away to be drawn. */
  frameBounds(file: string): DesignCanvasRect | undefined;
  /** The list, of one frame or of every frame of the page. */
  children(frame: string | null): ReactNode;
}

/** Layers of the new Design tab: at the left side of the frame it was opened
 * on, or at the left edge of the canvas for the whole page. */
export function DesignLayersCard(props: DesignLayersCardProps) {
  const { workspaceId, zoomActionsRef } = props;
  const open = useOpenDesignLayersCard(workspaceId);
  const shown = useDesignLayersCard(workspaceId);
  // Closed, not only hidden by another selection: the canvas goes back.
  const wasOpen = useRef(false);
  useLayoutEffect(() => {
    if (wasOpen.current && !open) zoomActionsRef.current?.giveRoomBack?.(movesAtOnce());
    wasOpen.current = open !== null;
  }, [open, zoomActionsRef]);
  return shown ? <ShownLayersCard key={shown.frame ?? ""} {...props} card={shown} /> : null;
}

function ShownLayersCard({ workspaceId, active, zoomActionsRef, frameBounds, children, card }: DesignLayersCardProps & {
  card: DesignLayersCardState;
}) {
  const { frame } = card;
  const elementRef = useRef<HTMLDivElement>(null);
  const frameBoundsRef = useRef(frameBounds);
  frameBoundsRef.current = frameBounds;

  useLayoutEffect(() => {
    const element = elementRef.current, canvas = canvasBeside(element);
    const surface = element?.closest("[data-design-workspace-surface]");
    const panel = surface?.querySelector<HTMLElement>("[data-design-floating-panel]");
    const list = element?.querySelector<HTMLElement>('[role="tree"]')?.parentElement;
    if (!active || !element || !surface || !canvas || !list) return;

    const panelOpen = () => designWorkspaceView(workspaceId).propertiesOpen;
    const area = () => {
      const { top, right, bottom } = measureDesignCanvasInsets(canvas);
      return { left: EDGE, top: top + EDGE, right: canvas.clientWidth - (panelOpen() ? right : 0) - EDGE,
        bottom: canvas.clientHeight - bottom - EDGE };
    };
    const crowded = () => {
      const { left, right } = area();
      return panelOpen() && right - left < element.offsetWidth + MIN_CANVAS_WIDTH;
    };
    const inCanvas = (target: Element): DesignCanvasRect => {
      const origin = canvas.getBoundingClientRect(), rect = target.getBoundingClientRect();
      return { x: rect.x - origin.x, y: rect.y - origin.y, width: rect.width, height: rect.height };
    };
    const drawnFrame = () => frame === null ? null : canvas.querySelector(`[data-design-frame="${CSS.escape(frame)}"]`);
    const frameRect = (): DesignCanvasRect | undefined => {
      const drawn = drawnFrame();
      if (drawn) return inCanvas(drawn);
      const bounds = frame === null ? undefined : frameBoundsRef.current(frame);
      const { zoom, panX, panY } = designWorkspaceView(workspaceId);
      return bounds && { x: bounds.x * zoom + panX, y: bounds.y * zoom + panY, width: bounds.width * zoom, height: bounds.height * zoom };
    };
    const leftmostFrame = () => [...canvas.querySelectorAll("[data-design-frame]")].map(inCanvas)
      .filter(({ x, y, height }) => x >= 0 && y < canvas.clientHeight && y + height > 0)
      .sort((a, b) => a.x - b.x)[0];
    const place = () => {
      const room = area(), head = element.firstElementChild as HTMLElement;
      const height = Math.max(0, Math.min(head.offsetHeight + list.offsetHeight, room.bottom - room.top,
        frame === null ? Infinity : FRAME_CARD_HEIGHT));
      element.style.height = `${height}px`;
      const beside = frameRect();
      const { x, y } = beside ? placeDesignLayersCard(beside, { width: element.offsetWidth, height }, room) : { x: room.left, y: room.top };
      element.style.transform = `translate(${x}px, ${y}px)`;
    };
    const makeRoom = () => {
      if (crowded()) useDesignWorkspaceUiStore.getState().setPanels(workspaceId, { propertiesOpen: false });
      // The page's list covers the frame at the left edge of the view.
      const beside = frame === null ? leftmostFrame() : frameRect();
      if (!beside) return;
      const selected = designBoundsOf(designWorkspaceView(workspaceId).selectedNodeIds.flatMap((id) =>
        drawnFrame()?.querySelector(`[data-design-layout-owner="${CSS.escape(id)}"]`) ?? []).map(inCanvas));
      const missing = designRoomForLayers(beside, selected ?? beside, element.offsetWidth, area());
      if (missing) zoomActionsRef.current?.makeRoom?.(missing, movesAtOnce());
    };
    /** Something took or gave back room without moving the camera. */
    const resize = () => {
      if (crowded()) closeDesignLayersCard(workspaceId);
      else place();
    };

    /** Opened for a frame out of view it stands at the edge; once the frame was
     * in view, it leaves together with it. */
    let seen = settledIn.has(card);
    const leftWithFrame = () => {
      const rect = frame === null ? undefined : frameRect();
      const inView = !rect || rect.x < canvas.clientWidth && rect.x + rect.width > 0 && rect.y < canvas.clientHeight && rect.y + rect.height > 0;
      if (inView) seen = true;
      setDesignLayersCardOutOfView(card, seen && !inView);
      return seen && !inView;
    };

    const stopRest = observeDesignSelectionRest(surface, (state) => {
      if (frame !== null && state !== "rest" || leftWithFrame()) {
        // What the card itself changes must not take it from under the pointer.
        if (state === "aside" && element.matches(":hover")) return;
        if (state !== "aside" && element.contains(document.activeElement)) canvas.focus({ preventScroll: true });
        element.removeAttribute("data-entering");
        element.setAttribute("data-aside", "");
        return;
      }
      if (!settledIn.has(card)) {
        settledIn.add(card);
        element.setAttribute("data-entering", "");
        makeRoom();
      }
      place();
      if (!element.hasAttribute("data-aside")) return;
      element.toggleAttribute("data-instant", movesAtOnce());
      element.removeAttribute("data-aside");
    });
    const sizes = new ResizeObserver(resize);
    for (const target of [list, canvas, panel]) if (target) sizes.observe(target);
    return () => {
      stopRest();
      sizes.disconnect();
    };
  }, [active, card, frame, workspaceId, zoomActionsRef]);

  // The canvas keeps the keys when the card that had the focus goes away.
  useLayoutEffect(() => {
    const element = elementRef.current;
    return () => {
      if (element?.contains(document.activeElement)) canvasBeside(element)?.focus({ preventScroll: true });
    };
  }, []);

  return (
    <div
      ref={elementRef}
      data-aside=""
      data-design-card="layers"
      data-design-card-page={frame === null ? "" : undefined}
      data-design-controls=""
      {...popoverBoundaryProps}
      className="zd-design-card bg-bg1 absolute flex flex-col overflow-hidden"
    >
      <PanelHeader size="panel" divider={false}>
        <PanelHeaderTitle>Layers</PanelHeaderTitle>
        <PanelHeaderActions>
          <span id={designLayersTabIds(workspaceId).actions} data-design-layers-actions="" className="contents" />
          <Tooltip label="Close" shortcut="L">
            <IconButton label="Close Layers" onClick={() => closeDesignLayersCard(workspaceId)}><X /></IconButton>
          </Tooltip>
        </PanelHeaderActions>
      </PanelHeader>
      {children(frame)}
    </div>
  );
}
