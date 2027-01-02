import { useLayoutEffect, useRef, type ReactNode } from "react";

import { popoverBoundaryProps } from "../../shared/ui/popover-boundary";
import { IconButton, PanelHeader, PanelHeaderActions, PanelHeaderTitle, Tooltip } from "../../shared/ui/primitives";
import type { DesignCanvasRect } from "./design-canvas-math";
import {
  DESIGN_CARD_WIDTH, DESIGN_MIN_CANVAS_WIDTH, designCanvasOf, designCardCanvas, designCardMovesAtOnce, designSurfaceAround, hideDesignCard, markDesignCardMoved,
  moveDesignCardAlong, observeDesignPan, passDesignCanvasWheel, showDesignCard, standDesignCard, type DesignCardSurface,
} from "./design-card-frame";
import { moveDesignCardByHead } from "./design-card-move";
import { designLayersTabIds } from "./design-floating-panel";
import { X } from "./design-icons";
import {
  designAreaBesideCard, designRoomForCards, designRoomForLayers, placeDesignLayersCard, placeMovedDesignCard, type DesignPlacementArea,
} from "./design-selection-placement";
import { observeDesignSelectionRest } from "./design-selection-rest";
import { closeDesignCard, designCardSpot, shownDesignCard, useDesignCard, useDesignWarningsShown, useOpenDesignCard, type DesignCardState } from "./state/design-cards";
import { designWorkspaceView, useDesignWorkspaceUiStore } from "./state/design-workspace-ui";

/** The head and about 14 lines. A page's list may take the whole height. */
const FRAME_CARD_HEIGHT = 440;
/** Near the bottom a card a person put there scrolls sooner, but never below this. */
const MOVED_CARD_HEIGHT = 200;

/** Openings the canvas already made room for. */
const settledIn = new WeakSet<DesignCardState>();

interface DesignLayersCardProps extends DesignCardSurface {
  /** The list, of one frame or of every frame of the page. */
  children(frame: string | null): ReactNode;
}

/** Layers of the new Design tab: at the left side of the frame it was opened
 * on, or at the left edge of the canvas for the whole page. */
export function DesignLayersCard(props: DesignLayersCardProps) {
  const { workspaceId, zoomActionsRef } = props;
  const open = useOpenDesignCard(workspaceId, "layers");
  const shown = useDesignCard(workspaceId, "layers");
  // Closed, not only hidden by another selection: the canvas goes back.
  const wasOpen = useRef(false);
  useLayoutEffect(() => {
    if (wasOpen.current && !open) zoomActionsRef.current?.giveRoomBack?.("layers", designCardMovesAtOnce());
    wasOpen.current = open !== null;
  }, [open, zoomActionsRef]);
  return shown ? <ShownLayersCard key={shown.frame ?? ""} {...props} card={shown} /> : null;
}

function ShownLayersCard({ workspaceId, active, zoomActionsRef, frameBounds, children, card }: DesignLayersCardProps & {
  card: DesignCardState;
}) {
  const { frame } = card;
  const warnings = useDesignWarningsShown(workspaceId);
  const elementRef = useRef<HTMLDivElement>(null);
  const frameBoundsRef = useRef(frameBounds);
  frameBoundsRef.current = frameBounds;

  useLayoutEffect(() => {
    const element = elementRef.current, surface = designSurfaceAround(element), canvas = designCanvasOf(surface);
    const panel = surface?.querySelector<HTMLElement>("[data-design-floating-panel]");
    const list = element?.querySelector<HTMLElement>('[role="tree"]')?.parentElement;
    if (!active || !element || !surface || !canvas || !list) return;

    const measure = designCardCanvas(workspaceId, canvas, (file) => frameBoundsRef.current(file));
    // Of the whole page this card is the left edge itself.
    const area = () => frame === null ? { ...measure.area(), left: 8 } : measure.area();
    const panelOpen = () => designWorkspaceView(workspaceId).propertiesOpen;
    const styleShown = () => {
      const style = shownDesignCard(workspaceId, "style");
      return style !== null && !designCardSpot(style);
    };
    const crowded = () => {
      if (!panelOpen() && !styleShown()) return false;
      const { left, right } = area();
      return right - left - (styleShown() ? DESIGN_CARD_WIDTH : 0) < element.offsetWidth + DESIGN_MIN_CANVAS_WIDTH;
    };
    /** What it was placed by, while the canvas is only moved. */
    let stands: { frame: DesignCanvasRect; size: { width: number; height: number }; room: DesignPlacementArea } | null = null;
    const place = () => {
      const head = element.firstElementChild as HTMLElement, spot = designCardSpot(card);
      const softly = markDesignCardMoved(element, spot !== null);
      stands = null;
      if (spot) {
        const room = measure.whole();
        const height = Math.max(0, Math.min(head.offsetHeight + list.offsetHeight, FRAME_CARD_HEIGHT, room.bottom - room.top,
          Math.max(MOVED_CARD_HEIGHT, room.bottom - room.top - spot.y)));
        element.style.height = `${height}px`;
        const size = { width: element.offsetWidth, height };
        standDesignCard(element, placeMovedDesignCard(spot, size, room), !element.hasAttribute("data-dragging"), size);
        return;
      }
      const room = area();
      const height = Math.max(0, Math.min(head.offsetHeight + list.offsetHeight, room.bottom - room.top,
        frame === null ? Infinity : FRAME_CARD_HEIGHT));
      element.style.height = `${height}px`;
      const beside = frame === null ? undefined : measure.frame(frame), size = { width: element.offsetWidth, height };
      if (beside) stands = { frame: beside, size, room: styleShown() ? designAreaBesideCard(room, "right", DESIGN_CARD_WIDTH) : room };
      standDesignCard(element, stands ? placeDesignLayersCard(stands.frame, size, stands.room) : { x: room.left, y: room.top }, softly, size);
    };
    const stopPan = observeDesignPan(canvas, (by) => {
      if (!stands || element.hasAttribute("data-aside")) return;
      stands.frame = { ...stands.frame, x: stands.frame.x + by.x, y: stands.frame.y + by.y };
      moveDesignCardAlong(element, placeDesignLayersCard(stands.frame, stands.size, stands.room));
    });
    const makeRoom = () => {
      if (crowded()) {
        closeDesignCard(workspaceId, "style");
        if (panelOpen()) useDesignWorkspaceUiStore.getState().setPanels(workspaceId, { propertiesOpen: false });
      }
      // The page's list covers the frame at the left edge of the view.
      const beside = frame === null ? measure.leftmostFrame() : measure.frame(frame);
      if (!beside) return;
      const selection = (frame === null ? null : measure.selection(frame)) ?? beside;
      const missing = frame !== null && styleShown()
        ? designRoomForCards(beside, selection, { left: DESIGN_CARD_WIDTH, right: DESIGN_CARD_WIDTH }, area())
        : designRoomForLayers(beside, selection, DESIGN_CARD_WIDTH, area());
      if (missing) zoomActionsRef.current?.makeRoom?.("layers", missing, designCardMovesAtOnce());
    };
    /** Something took or gave back room without moving the camera. */
    const resize = () => {
      // During a zoom the first resize can precede makeRoom. The opening
      // card gets the first choice of space when the camera comes to rest.
      if (!settledIn.has(card)) return;
      if (!designCardSpot(card) && crowded()) closeDesignCard(workspaceId, "layers");
      else place();
    };

    const stopRest = observeDesignSelectionRest(surface, (state) => {
      if (state === "value") return;
      const moved = designCardSpot(card) !== null;
      // Where a person put it, it is in nobody's way.
      if (moved && state !== "rest" && !element.hasAttribute("data-aside")) return;
      if (frame !== null && state !== "rest") {
        // What the card itself changes must not take it from under the pointer.
        if (state === "changing" && element.matches(":hover")) return;
        if (state === "quiet" && element.contains(document.activeElement)) canvas.focus({ preventScroll: true });
        hideDesignCard(element);
        return;
      }
      if (!settledIn.has(card)) {
        settledIn.add(card);
        element.setAttribute("data-entering", "");
        makeRoom();
      }
      place();
      showDesignCard(element);
    });
    const stopMoving = moveDesignCardByHead({ element, card, canvas, area: measure.whole, place });
    const stopWheel = passDesignCanvasWheel(element, canvas);
    const sizes = new ResizeObserver(resize);
    for (const target of [list, canvas, panel]) if (target) sizes.observe(target);
    return () => {
      stopRest();
      stopPan();
      stopWheel();
      stopMoving();
      sizes.disconnect();
    };
  }, [active, card, frame, warnings, workspaceId, zoomActionsRef]);

  // The canvas keeps the keys when the card that had the focus goes away.
  useLayoutEffect(() => {
    const element = elementRef.current;
    return () => {
      if (element?.contains(document.activeElement)) designCanvasOf(designSurfaceAround(element))?.focus({ preventScroll: true });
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
      <PanelHeader size="panel" divider={false} data-design-card-head="">
        <PanelHeaderTitle>Layers</PanelHeaderTitle>
        <PanelHeaderActions>
          <span id={designLayersTabIds(workspaceId).actions} data-design-layers-actions="" className="contents" />
          <Tooltip label="Close" shortcut="L">
            <IconButton label="Close Layers" onClick={() => closeDesignCard(workspaceId, "layers")}><X /></IconButton>
          </Tooltip>
        </PanelHeaderActions>
      </PanelHeader>
      {children(frame)}
    </div>
  );
}
