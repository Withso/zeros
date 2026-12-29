import { memo, useCallback, useLayoutEffect, useMemo, useRef, type RefObject } from "react";
import { useShallow } from "zustand/react/shallow";

import { matchesShortcutLetter } from "../../shared/lib/shortcut-letter";
import { getLastInputModality } from "../../shared/ui/overlay-focus";
import { IconButton, Toolbar, Tooltip } from "../../shared/ui/primitives";
import { observeDesignCanvasPaint, readDesignCanvasFrameBounds } from "./design-canvas-camera";
import { measureDesignCanvasInsets } from "./design-canvas-insets";
import { designLayerIsDrawn, type DesignCanvasRect, type DesignViewport } from "./design-canvas-math";
import { isDesignCanvasGliding } from "./design-canvas-room";
import { DESIGN_CARD_SHOWN, DESIGN_REST_AFTER_CAMERA_MS, designCardMovesAtOnce, designCardPlace, moveDesignCardAlong, standDesignCard } from "./design-card-frame";
import { DesignComponentSign } from "./design-component-sign";
import { Adjust, Agent, Layers } from "./design-icons";
import { designSelectionSpansFrames, designSelectionTargetKey, type DesignSelectionTarget } from "./design-selected-targets";
import {
  DESIGN_FRAME_NAME_LINE, designBoundsOf, designToolsSide, keepDesignSelectionTools, moveDesignSelectionTools, placeDesignSelectionTools, type DesignPlacementArea,
} from "./design-selection-placement";
import { publishDesignSelectionRest, type DesignSelectionRest } from "./design-selection-rest";
import { observeDesignValueChange } from "./design-value-change";
import { toggleDesignFullPanel, toggleDesignLayersCard, toggleDesignStyleCard, useDesignCard } from "./state/design-cards";
import { useDesignRuntimeStore } from "./state/design-runtime-store";

/** How long everything rests before the tools come back. */
const REST_AFTER_EDIT_MS = 300;
/** Between two single steps of a value nothing comes back. */
const REST_AFTER_STEP_MS = 1000;
/** A press that moves less than this is a click. */
const DRAG_THRESHOLD = 3;
/** How often a held key's own rest is asked for again. */
const HELD_CHECK_MS = 100;
/** A second click within this time belongs to the first one. */
const DOUBLE_CLICK_MS = 500;
const CLICK_EVENTS = ["pointerdown", "mousedown", "pointerup", "mouseup", "click", "dblclick"] as const;
const EDGE = 8;
/** Chrome that comes and goes at the bottom, where the tools go without room. */
const PASSING_CHROME = "[data-design-canvas-ask], [data-design-agent-activity]";
/** Lies over a frame that can't be shown, with a button to try again. */
const FRAME_PROBLEM = "[data-design-frame-problem-surface]";
const FRAME_RETRY = "[data-design-frame-retry]";
/** Marks at the selection that a pointer takes hold of. */
const HANDLES = "[data-design-inline-spacing], [data-design-radius-handle]";
const CANVAS_TOOLS = '[data-design-canvas-tools-rail] [role="toolbar"]';
/** The tools leave with the selection, so the second click of a double click
 * would fall on what lies below. */
function keepSecondClick({ clientX, clientY }: { clientX: number; clientY: number }): void {
  const until = performance.now() + DOUBLE_CLICK_MS;
  let second = false;
  const keep = (event: MouseEvent) => {
    if (event.type === "pointerdown") {
      second = performance.now() < until && Math.hypot(event.clientX - clientX, event.clientY - clientY) <= DRAG_THRESHOLD;
      if (!second) end();
    }
    if (!second) return;
    event.preventDefault();
    event.stopPropagation();
    // The dblclick comes before the timer.
    if (event.type === "click") window.setTimeout(end);
  };
  const end = () => { for (const type of CLICK_EVENTS) window.removeEventListener(type, keep, true); };
  for (const type of CLICK_EVENTS) window.addEventListener(type, keep, true);
  window.setTimeout(() => { if (!second) end(); }, DOUBLE_CLICK_MS);
}
/** The canvas around the tools, found from inside: when both mount together,
 * a ref of the canvas is set only after the first effects of the tools. */
const canvasAround = (element: Element | null): HTMLElement | null =>
  element?.closest<HTMLElement>("[data-design-canvas-viewport]") ?? null;
/** On the canvas while a press holds something, anywhere in the window. */
export const DESIGN_PRESSED = "data-design-pressed";
/** On the canvas while a hand changes the selection: its `place`, its `size`,
 * its `turn` or a `value`. The stylesheet then shows only the result. Unlike
 * `data-design-selection-changing` it stays away for keys, undo and agents. */
const IN_HAND = "data-design-in-hand";
/** For the moment in which the lines fade back. */
const FROM_HAND = "data-design-from-hand";
const BACK_MS = 150;

export type DesignSelectionPanel = "layers" | "style" | "properties";

/** L opens Layers and S the style card of the selection, ⇧S the full panel. */
export function designSelectionPanelShortcut(event: KeyboardEvent): DesignSelectionPanel | null {
  if (event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return null;
  if (matchesShortcutLetter(event, "s")) return event.shiftKey ? "properties" : "style";
  return !event.shiftKey && matchesShortcutLetter(event, "l") ? "layers" : null;
}

export function toggleDesignSelectionPanel(workspaceId: string, panel: DesignSelectionPanel, pageFrames?: readonly string[]): void {
  if (panel === "layers") toggleDesignLayersCard(workspaceId, pageFrames);
  else if (panel === "style") toggleDesignStyleCard(workspaceId);
  else toggleDesignFullPanel(workspaceId);
}

/** The part of an inline style that says where an outline or a frame is. */
function paintedPlace(element: HTMLElement): { place: string; size: string } {
  const { left, top, width, height, transform } = element.style;
  return { place: [left, top, transform].join(), size: [width, height].join() };
}

function isUnder(element: HTMLElement, { x, y }: { x: number; y: number }): boolean {
  const rect = element.getBoundingClientRect();
  return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
}

/** How many of these frames can't be shown. */
const problemsOf = (frames: readonly HTMLElement[]): number =>
  frames.filter((frame) => frame.querySelector(FRAME_PROBLEM)).length;

const surfaceOf = (element: Element) => element.closest("[data-design-workspace-surface]");

const sameRect = (a: DesignCanvasRect, b: DesignCanvasRect): boolean =>
  (["x", "y", "width", "height"] as const).every((side) => Math.abs(a[side] - b[side]) < 0.5);

type Held = "place" | "size" | "turn" | "value";
/** What a press on the canvas may change of the selection. */
const heldBy = (target: Element): Held => target.closest("[data-design-resize-handles]") ? "size"
  : target.closest("[data-design-rotate-corner]") ? "turn" : target.closest(HANDLES) ? "value" : "place";

type CanvasFrame = DesignCanvasRect & { file: string; kind?: string };

export const DesignSelectionTools = memo(function DesignSelectionTools({
  workspaceId, world, frames, frameElement, targets, quiet, panning, moving, measuring, agentWorking, askUnavailable, askOpen, onAsk, mainAction, mainName, onOpenMain,
}: {
  workspaceId: string;
  world: RefObject<HTMLDivElement>;
  frames: readonly CanvasFrame[];
  frameElement(file: string): HTMLElement | undefined;
  /** Empty while the selection shows no tools: it stays mounted to follow a
   * press that selects and drags at once. */
  targets: readonly DesignSelectionTarget[];
  /** A drawing tool, typing or playback has the canvas. */
  quiet: boolean;
  /** Whether a press on the canvas moves the canvas. */
  panning(): boolean;
  /** Held keys move the selection; only its outline's absence shows it. */
  moving: boolean;
  /** Option shows distances, which may lie anywhere around the selection. */
  measuring: boolean;
  agentWorking: boolean;
  /** Why the agent can't be asked now. */
  askUnavailable: string | undefined;
  askOpen: boolean;
  onAsk(): void;
  /** What the sign of a selected instance does, or null for all else. */
  mainAction: string | null;
  /** The component of the selected instance, with its variant. */
  mainName: string | null;
  onOpenMain(): void;
}) {
  const elementRef = useRef<HTMLDivElement>(null);
  const cameraRef = useRef<DesignViewport | null>(null);
  const layersShown = useDesignCard(workspaceId, "layers") !== null;
  const styleShown = useDesignCard(workspaceId, "style") !== null;
  const framesByFile = useMemo(() => new Map(frames.map((frame) => [frame.file, frame])), [frames]);
  // One rect per target; a layer without measured details has none yet, and a
  // hidden one never has: the tools then stand at its frame.
  const layerRects = useDesignRuntimeStore(useShallow((state) => targets.map((target) => {
    const details = target.nodeId ? state.byWorkspace[workspaceId]?.frames[target.frame]?.detailsByNode[target.nodeId] : undefined;
    return details && !designLayerIsDrawn(details) ? null : details?.rect;
  })));
  /** In different frames the tools stand at what was selected last. */
  const front = designSelectionSpansFrames(targets) ? targets[0]!.frame : null;
  /** The box around the rect of each member, or null until all are measured. */
  const boundsOf = (rectOf: (frame: CanvasFrame, nodeId: string | undefined, layer: DesignCanvasRect | null | undefined) => DesignCanvasRect) => {
    const rects: DesignCanvasRect[] = [];
    for (const [index, target] of targets.entries()) {
      if (front && target.frame !== front) continue;
      const frame = framesByFile.get(target.frame), layer = layerRects[index];
      if (!frame || (target.nodeId && layer === undefined)) return null;
      if (layer === null && layerRects.some(Boolean)) continue;
      rects.push(rectOf(frame, target.nodeId, layer));
    }
    return designBoundsOf(rects);
  };
  const outlineOf = (file: string, nodeId: string) =>
    frameElement(file)?.querySelector<HTMLElement>(`[data-design-layout-owner="${CSS.escape(nodeId)}"]`) ?? undefined;

  /** Where they stand, and by what. `moved` once the canvas took them along. */
  const keptRef = useRef<{
    bounds: DesignCanvasRect; place: { x: number; y: number }; framed: "frame" | "layer"; size: { width: number; height: number }; area: DesignPlacementArea; moved: boolean;
    start: { bounds: DesignCanvasRect; place: { x: number; y: number } };
  } | null>(null);
  const placeRef = useRef<() => boolean>(() => false);
  placeRef.current = () => {
    const element = elementRef.current, camera = cameraRef.current, canvas = canvasAround(element);
    if (!element || !camera || !canvas) return false;
    problemsRef.current = problemsOf(framesRef.current());
    const origin = canvas.getBoundingClientRect();
    const inCanvas = (rect: DOMRect): DesignCanvasRect =>
      ({ x: rect.x - origin.x, y: rect.y - origin.y, width: rect.width, height: rect.height });
    // What is painted is ahead of the saved geometry: a gesture, a held key,
    // a field and an undo all paint first and are confirmed later. Of a frame
    // that can't be shown only the frame itself is there.
    const bounds = boundsOf((frame, nodeId, layer) => {
      const article = frameElement(frame.file), shown = !article?.querySelector(FRAME_PROBLEM);
      const outline = nodeId && shown ? outlineOf(frame.file, nodeId)?.getBoundingClientRect() : undefined;
      if (outline?.width && outline.height) return inCanvas(outline);
      const { x, y, width, height } = article && readDesignCanvasFrameBounds(article) || frame;
      const rect = layer && shown ? { x: x + layer.x, y: y + layer.y, width: layer.width, height: layer.height } : { x, y, width, height };
      return { x: rect.x * camera.zoom + camera.panX, y: rect.y * camera.zoom + camera.panY,
        width: rect.width * camera.zoom, height: rect.height * camera.zoom };
    });
    if (!bounds) return false;
    const framed = targets.every((target, index) => front && target.frame !== front || framesByFile.get(target.frame)?.kind !== "text" &&
      (!target.nodeId || layerRects[index] === null || frameElement(target.frame)?.querySelector(FRAME_PROBLEM)));
    const insets = measureDesignCanvasInsets(canvas);
    const size = { width: element.offsetWidth, height: element.offsetHeight };
    const area = { left: insets.left + EDGE, top: insets.top + EDGE,
      right: canvas.clientWidth - insets.right - EDGE, bottom: canvas.clientHeight - insets.bottom - EDGE };
    const rectsOf = (selector: string) =>
      [...canvas.querySelectorAll(selector)].map((found) => inCanvas(found.getBoundingClientRect()));
    const cards = surfaceOf(canvas)?.querySelectorAll("[data-design-card]:not([data-aside])") ?? [];
    const chrome = [...rectsOf(`${PASSING_CHROME}, ${FRAME_RETRY}`),
      ...[...cards].map((card) => designCardPlace(card as HTMLElement) ?? inCanvas(card.getBoundingClientRect()))];
    const selected = new Set(targets.map(({ frame }) => frame));
    const marks = rectsOf(HANDLES);
    for (const { frame, nodeId } of targets) {
      const beside = front && frame !== front && nodeId ? outlineOf(frame, nodeId)?.getBoundingClientRect() : undefined;
      if (beside?.width) marks.push(inCanvas(beside));
    }
    for (const frame of frames) {
      const x = frame.x * camera.zoom + camera.panX, y = frame.y * camera.zoom + camera.panY - DESIGN_FRAME_NAME_LINE;
      // Of the selected frame only its name; the rest of it is the selection's.
      marks.push({ x, y, width: frame.width * camera.zoom,
        height: DESIGN_FRAME_NAME_LINE + (selected.has(frame.file) ? 0 : frame.height * camera.zoom) });
    }
    const kept = keptRef.current;
    const framedAs = framed ? "frame" : "layer", stood = !!kept && sameRect(kept.bounds, bounds), moved = stood && kept.moved;
    const stays = moved ? designToolsSide(kept.place, kept.bounds) : undefined;
    const place = (element.matches(":hover") && kept && stood
      ? keepDesignSelectionTools(kept.place, size, area, chrome) : null) ??
      placeDesignSelectionTools(bounds, framedAs, size, area, chrome, marks, stays) ??
      // Beside the canvas tools the strip at the bottom is free.
      placeDesignSelectionTools(bounds, framedAs, size, { ...area, bottom: canvas.clientHeight - EDGE }, [...chrome, ...rectsOf(CANVAS_TOOLS)], marks, stays);
    keptRef.current = place && { bounds, place, framed: framedAs, size, area, moved, start: { bounds, place } };
    // It makes way for a card, or comes back after a pan, before a person's eyes.
    if (place) standDesignCard(element, place, moved || stood && !designCardMovesAtOnce(), size);
    return place !== null;
  };
  /** The painted elements of the selection: frames, and outlines of layers. */
  const paintedRef = useRef<() => HTMLElement[]>(() => []);
  paintedRef.current = () => targets.flatMap(({ frame, nodeId }) =>
    (nodeId ? outlineOf(frame, nodeId) : frameElement(frame)) ?? []);

  const problemsRef = useRef(0);
  const framesRef = useRef<() => HTMLElement[]>(() => []);
  framesRef.current = () => [...new Set(targets.map(({ frame }) => frame))].flatMap((file) => frameElement(file) ?? []);

  const restRef = useRef({ timer: 0, due: 0, pressed: false, dragging: false, value: false, along: false });
  /** Where the last click on the canvas was: tools that arrive under it leave
   * the second click of a double-click to the canvas. */
  const clickRef = useRef({ x: 0, y: 0, until: 0, timer: 0 });
  const movingRef = useRef(moving), panningRef = useRef(panning);
  panningRef.current = panning;
  const quietRef = useRef(false);
  quietRef.current = quiet;
  const watchRef = useRef<(() => void) | null>(null);
  const watchRoomRef = useRef<(() => void) | null>(null);
  const hide = useCallback(() => {
    const element = elementRef.current;
    if (!element) return;
    // The canvas keeps its keys when the tool that had the focus goes away.
    if (element.contains(document.activeElement)) canvasAround(element)?.focus({ preventScroll: true });
    element.hidden = true;
  }, []);
  const tell = useCallback((state: DesignSelectionRest) => {
    const surface = elementRef.current && surfaceOf(elementRef.current);
    if (surface) publishDesignSelectionRest(surface, state);
  }, []);
  /** The lines come back softly after a hand, at once after a key. */
  const backRef = useRef(0);
  const letGoRef = useRef<() => void>(() => {});
  letGoRef.current = () => {
    restRef.current.value = false;
    const canvas = canvasAround(elementRef.current);
    if (!canvas?.hasAttribute(IN_HAND)) return;
    canvas.removeAttribute(IN_HAND);
    if (getLastInputModality() === "keyboard") return;
    canvas.setAttribute(FROM_HAND, "");
    window.clearTimeout(backRef.current);
    backRef.current = window.setTimeout(() => canvas.removeAttribute(FROM_HAND), BACK_MS);
  };
  /** Whoever holds the selection settles it on release. */
  const settle = useCallback(() => {
    const rest = restRef.current, element = elementRef.current;
    if (rest.timer || rest.pressed || movingRef.current) return;
    if (!element) return;
    letGoRef.current();
    canvasAround(element)?.removeAttribute("data-design-selection-changing");
    // Cards first: the tools keep clear of them.
    tell(quietRef.current ? "quiet" : "rest");
    // Measured while laid out; without a place it leaves the page again.
    element.hidden = false;
    if (!placeRef.current()) hide();
    const click = clickRef.current, left = click.until - performance.now();
    if (left > 0 && !click.timer && isUnder(element, click)) {
      element.setAttribute("data-yielding", "");
      click.timer = window.setTimeout(() => {
        click.timer = 0;
        element.removeAttribute("data-yielding");
      }, left);
    }
    element.toggleAttribute("data-instant", getLastInputModality() === "keyboard");
    element.removeAttribute("data-aside");
    element.removeAttribute("data-out");
    watchRef.current?.();
    watchRoomRef.current?.();
  }, [hide, tell]);
  /** Settles `delay` after the last call. The camera calls this on every
   * picture, so a running timer only gets a later time. */
  const settleAfter = useCallback((delay: number) => {
    const rest = restRef.current;
    rest.due = Math.max(rest.due, performance.now() + delay);
    if (rest.timer) return;
    const wait = (time: number) => {
      rest.timer = window.setTimeout(() => {
        rest.timer = 0;
        const left = rest.due - performance.now();
        if (left > 1) wait(left);
        // A frame moved by keys rests without its chrome for longer.
        else if (paintedRef.current().some((painted) => painted.hasAttribute("data-design-frame-gesture"))) wait(HELD_CHECK_MS);
        else settle();
      }, time);
    };
    wait(delay);
  }, [settle]);
  /** Puts the tools away now, and back when everything rests. */
  const stepAside = useCallback((delay: number, state: "moving" | "changing" = "changing") => {
    const rest = restRef.current, element = elementRef.current;
    rest.along = false;
    if (!element?.hasAttribute("data-aside")) element?.setAttribute("data-aside", "");
    tell(rest.value && state === "changing" ? "value" : state);
    settleAfter(delay);
  }, [settleAfter, tell]);
  /** The canvas is only moved: the tools stay at the selection, and leave the
   * view with it. */
  const goAlong = useCallback((by: { x: number; y: number }) => {
    const rest = restRef.current, element = elementRef.current, kept = keptRef.current;
    if (!rest.timer) rest.along = true;
    settleAfter(DESIGN_REST_AFTER_CAMERA_MS);
    if (!kept || !element || element.hidden || !rest.along) return;
    const bounds = { ...kept.bounds, x: kept.bounds.x + by.x, y: kept.bounds.y + by.y };
    const place = moveDesignSelectionTools(kept.start.place, kept.start.bounds, bounds, kept.framed, kept.size, kept.area);
    keptRef.current = { ...kept, bounds, place: place ?? kept.place, moved: true };
    element.toggleAttribute("data-out", !place);
    if (place) moveDesignCardAlong(element, place);
  }, [settleAfter]);
  /** Names what changes for the canvas stylesheet, which shows a changing size. */
  const markChanging = useCallback((what: "place" | "size") => {
    // The row in the hand shows the number already.
    if (!restRef.current.value) canvasAround(elementRef.current)?.setAttribute("data-design-selection-changing", what);
  }, []);
  const takeInHand = useCallback((what: Held) => {
    if (what === "value") restRef.current.value = true;
    canvasAround(elementRef.current)?.setAttribute(IN_HAND, what);
  }, []);

  useLayoutEffect(() => {
    const element = elementRef.current, canvas = canvasAround(element), layer = world.current;
    if (!canvas || !element || !layer) return;
    const rest = restRef.current;

    let shown = { width: 0, height: 0 };
    const stopCamera = observeDesignCanvasPaint(layer, (camera, size) => {
      const before = cameraRef.current;
      const resized = shown.width !== size.width || shown.height !== size.height;
      const moved = before && (before.zoom !== camera.zoom || before.panX !== camera.panX || before.panY !== camera.panY || resized);
      cameraRef.current = camera;
      shown = size;
      if (!moved) return;
      // While the canvas makes room for a card, all of it moves as one.
      if (isDesignCanvasGliding(layer)) settle();
      else if (before.zoom === camera.zoom && !resized) goAlong({ x: camera.panX - before.panX, y: camera.panY - before.panY });
      else stepAside(DESIGN_REST_AFTER_CAMERA_MS, "moving");
    });

    const click = clickRef.current;
    const stopYielding = () => {
      window.clearTimeout(click.timer);
      Object.assign(click, { until: 0, timer: 0 });
      element.removeAttribute("data-yielding");
    };
    let press: { x: number; y: number; what: Held } | null = null;
    // A press anywhere may hold a value of the selection, as a field of the
    // panel does; only one on the canvas drags the selection itself.
    const down = (event: PointerEvent) => {
      if (!event.isPrimary || event.button !== 0 || !(event.target instanceof Element) || element.contains(event.target)) return;
      if (canvas.contains(event.target) && panningRef.current()) return;
      rest.pressed = true;
      canvas.setAttribute(DESIGN_PRESSED, "");
      if (canvas.contains(event.target)) press = { x: event.clientX, y: event.clientY,
        what: heldBy(event.target) };
    };
    const end = () => {
      if (!rest.pressed) return;
      stopYielding();
      if (press && !rest.dragging) Object.assign(click, { x: press.x, y: press.y, until: performance.now() + DOUBLE_CLICK_MS });
      press = null;
      rest.pressed = false;
      canvas.removeAttribute(DESIGN_PRESSED);
      if (rest.dragging || rest.value) {
        rest.dragging = false;
        stepAside(REST_AFTER_EDIT_MS);
      } else settle();
    };
    /** Blur is heard from every field on its way down; only the window's ends a press. */
    const blur = (event: FocusEvent) => { if (event.target === window) end(); };
    const move = (event: PointerEvent) => {
      if (!event.isPrimary) return;
      if (click.timer && !rest.pressed && !isUnder(element, { x: event.clientX, y: event.clientY })) stopYielding();
      if (rest.pressed && !(event.buttons & 1)) { end(); return; }
      if (!press || rest.dragging || Math.hypot(event.clientX - press.x, event.clientY - press.y) < DRAG_THRESHOLD) return;
      rest.dragging = true;
      // A value stepped by keys a moment ago is out of the hand now.
      rest.value = false;
      // A drag that starts beside the selection moves none of it. Only its
      // paint tells a move from drawing a box around layers.
      if (press.what !== "place") takeInHand(press.what);
      if (press.what !== "value") markChanging(press.what === "size" ? "size" : "place");
      stepAside(REST_AFTER_EDIT_MS);
    };
    const options = { capture: true, passive: true };
    window.addEventListener("pointerdown", down, options);
    window.addEventListener("pointermove", move, options);
    for (const name of ["pointerup", "pointercancel"]) window.addEventListener(name, end, options);
    window.addEventListener("blur", blur, options);

    const stopValues = observeDesignValueChange(workspaceId, (change) => {
      if (change === "tried") {
        takeInHand("value");
        stepAside(rest.pressed ? REST_AFTER_EDIT_MS : REST_AFTER_STEP_MS);
      } else if (rest.value && !rest.pressed) {
        window.clearTimeout(rest.timer);
        Object.assign(rest, { timer: 0, due: 0 });
        stepAside(REST_AFTER_EDIT_MS);
      }
    });

    // Floating chrome takes and gives back room without moving the camera.
    const room = new Set<Element>();
    const roomObserver = new ResizeObserver(() => { if (rest.pressed) stepAside(REST_AFTER_EDIT_MS); else settle(); });
    // A row opens its card without a change of the selection. After a press or
    // a move they settle anyway.
    const surface = surfaceOf(canvas);
    const cardShown = ({ target }: Event) => {
      if (target instanceof Element && target.matches('[data-design-card="beside"]') && !room.has(target) && !rest.pressed && !rest.timer) settle();
    };
    surface?.addEventListener(DESIGN_CARD_SHOWN, cardShown);
    // A card follows a new selection a moment later, and until then it can
    // stand where the tools belong.
    const cards = new Map<Node, string>();
    const cardObserver = new MutationObserver((records) => {
      // One in the hand is above the tools. They make room where it is let go.
      const moved = records.filter(({ target }) => !(target as HTMLElement).hasAttribute("data-dragging") &&
        cards.get(target) !== (target as HTMLElement).style.transform);
      for (const { target } of moved) cards.set(target, (target as HTMLElement).style.transform);
      if (moved.length) settle();
    });
    // Held keys, fields of the panel and a refused save paint the selection
    // without telling React.
    const painted = new Map<Element, { place: string; size: string }>();
    const readPaint = (records: readonly MutationRecord[]) => {
      let what: "place" | "size" | null = null;
      for (const { target } of records) {
        const before = painted.get(target as Element);
        if (!before) continue;
        const now = paintedPlace(target as HTMLElement);
        painted.set(target as Element, now);
        if (before.size !== now.size) what = "size";
        else if (before.place !== now.place) what ??= "place";
      }
      if (!what) return;
      // Dragging puts the tools away by itself. A layer moved right after a
      // step still gets the size that step saved.
      if (!rest.dragging || (what === "size" && press?.what !== "place")) markChanging(what);
      if (rest.dragging && press?.what === "place") takeInHand("place");
      if (!rest.dragging) stepAside(REST_AFTER_EDIT_MS);
    };
    const paintObserver = new MutationObserver(readPaint);
    // Whether a frame can be shown is known only where it is drawn.
    const watched = new Set<HTMLElement>();
    const problemObserver = new MutationObserver(() => {
      if (problemsRef.current !== problemsOf(framesRef.current())) settle();
    });
    watchRef.current = () => {
      const frames = framesRef.current();
      if (frames.length !== watched.size || !frames.every((frame) => watched.has(frame))) {
        problemObserver.disconnect();
        watched.clear();
        for (const frame of frames) {
          watched.add(frame);
          problemObserver.observe(frame, { childList: true, subtree: true });
        }
      }
      const elements = paintedRef.current();
      if (elements.length === painted.size && elements.every((element) => painted.has(element))) return;
      readPaint(paintObserver.takeRecords());
      paintObserver.disconnect();
      painted.clear();
      for (const element of elements) {
        painted.set(element, paintedPlace(element));
        paintObserver.observe(element, { attributeFilter: ["style"] });
      }
    };
    watchRoomRef.current = () => {
      const chrome = new Set([
        ...surfaceOf(canvas)?.querySelectorAll("[data-design-floating-panel], [data-design-card]") ?? [],
        ...canvas.querySelectorAll(PASSING_CHROME),
      ]);
      for (const element of room) if (!chrome.has(element)) { room.delete(element); roomObserver.unobserve(element); }
      for (const element of chrome) if (!room.has(element)) { room.add(element); roomObserver.observe(element); }
      const shown = [...chrome].filter((element): element is HTMLElement => element instanceof HTMLElement && element.matches("[data-design-card]"));
      const same = shown.length === cards.size && shown.every((element) => cards.has(element));
      if (!same) cardObserver.disconnect();
      cards.clear();
      for (const element of shown) {
        cards.set(element, element.style.transform);
        if (!same) cardObserver.observe(element, { attributeFilter: ["style", "data-dragging"] });
      }
    };
    return () => {
      stopCamera();
      stopValues();
      surface?.removeEventListener(DESIGN_CARD_SHOWN, cardShown);
      roomObserver.disconnect();
      cardObserver.disconnect();
      paintObserver.disconnect();
      problemObserver.disconnect();
      watchRef.current = watchRoomRef.current = null;
      window.clearTimeout(rest.timer);
      window.clearTimeout(backRef.current);
      Object.assign(rest, { timer: 0, due: 0, pressed: false, dragging: false, value: false, along: false });
      stopYielding();
      for (const name of ["data-design-selection-changing", DESIGN_PRESSED, IN_HAND, FROM_HAND]) canvas.removeAttribute(name);
      window.removeEventListener("pointerdown", down, options);
      window.removeEventListener("pointermove", move, options);
      for (const name of ["pointerup", "pointercancel"]) window.removeEventListener(name, end, options);
      window.removeEventListener("blur", blur, options);
    };
  }, [goAlong, markChanging, settle, stepAside, takeInHand, workspaceId, world]);

  useLayoutEffect(() => {
    if (movingRef.current === moving) return;
    movingRef.current = moving;
    stepAside(REST_AFTER_EDIT_MS);
  }, [moving, stepAside]);

  // A new selection has its tools at once, or when the press that made it ends
  // without a drag. A confirmed place is mostly the painted one already.
  const { x, y, width, height } = boundsOf((frame, _nodeId, layer) => layer
    ? { x: frame.x + layer.x, y: frame.y + layer.y, width: layer.width, height: layer.height } : frame) ?? {};
  const selection = targets.map(designSelectionTargetKey).join();
  const selectedFrame = targets[0]?.frame;
  const selectionRef = useRef({ selection: "", selectedFrame });
  useLayoutEffect(() => {
    const before = selectionRef.current;
    selectionRef.current = { selection, selectedFrame };
    const rest = restRef.current;
    // The value belonged to the selection before this one, as did the place
    // the canvas was taking the tools to.
    if (before.selection !== selection && (rest.value || rest.timer && rest.along)) {
      letGoRef.current();
      window.clearTimeout(rest.timer);
      Object.assign(rest, { timer: 0, due: 0 });
    }
    if (before.selection !== selection && rest.pressed && !rest.dragging) {
      hide();
      // Another layer of the same frame leaves the frame's card standing.
      if (before.selectedFrame !== selectedFrame) tell("moving");
    } else settle();
  }, [agentWorking, askOpen, height, hide, layersShown, mainAction, quiet, selectedFrame, selection, settle, styleShown, tell, width, x, y]);
  // React may have replaced an outline without moving it.
  useLayoutEffect(() => { watchRef.current?.(); });

  // With Shift or Command held a click adds or enters a layer, also one that
  // lies under the tools.
  useLayoutEffect(() => {
    const reach = (event: Event) => elementRef.current?.toggleAttribute("data-reaching",
      (event instanceof KeyboardEvent || event instanceof PointerEvent) && (event.shiftKey || event.metaKey || event.ctrlKey));
    const options = { capture: true, passive: true } as const, types = ["keydown", "keyup", "pointermove", "blur"] as const;
    for (const type of types) window.addEventListener(type, reach, options);
    return () => { for (const type of types) window.removeEventListener(type, reach, options); };
  }, []);

  return (
    <Toolbar
      ref={elementRef}
      hidden
      aria-label="Selection tools"
      data-design-controls=""
      data-design-selection-tools=""
      data-measuring={measuring ? "" : undefined}
      // A click leaves the keyboard with the canvas.
      onMouseDown={(event) => event.preventDefault()}
      className="z-chrome ease-standard data-instant:transition-none data-aside:pointer-events-none data-aside:opacity-0 data-aside:transition-none data-moving-along:pointer-events-none data-out:pointer-events-none data-out:opacity-0 data-measuring:pointer-events-none data-measuring:opacity-0 data-measuring:transition-none data-yielding:pointer-events-none data-reaching:pointer-events-none absolute top-0 left-0 transition-opacity duration-fast motion-reduce:transition-none"
    >
      {mainAction ? (
        <Tooltip label={mainName ? `${mainName} · ${mainAction}` : mainAction} side="bottom">
          <IconButton size="dense" label={mainAction} data-design-open-main=""
            onClick={(event) => { if (event.detail) keepSecondClick(event); onOpenMain(); }}>
            <DesignComponentSign kind="instance" />
          </IconButton>
        </Tooltip>
      ) : null}
      <Tooltip label="Layers" shortcut="L" side="bottom">
        <IconButton size="dense" label="Layers" aria-pressed={layersShown} aria-keyshortcuts="L"
          onClick={() => toggleDesignSelectionPanel(workspaceId, "layers")}>
          <Layers />
        </IconButton>
      </Tooltip>
      <Tooltip label="Style" shortcut="S" side="bottom">
        <IconButton size="dense" label="Style" aria-pressed={styleShown} aria-keyshortcuts="S"
          onClick={() => toggleDesignSelectionPanel(workspaceId, "style")}>
          <Adjust />
        </IconButton>
      </Tooltip>
      <Tooltip label={askUnavailable ?? "Ask agent"} shortcut={askUnavailable ? undefined : "⌘L"} side="bottom">
        <IconButton size="dense" label="Ask agent" aria-pressed={askOpen} aria-keyshortcuts="Meta+L"
          aria-disabled={askUnavailable ? true : undefined} onClick={() => { if (!askUnavailable) onAsk(); }}>
          <Agent />
        </IconButton>
      </Tooltip>
    </Toolbar>
  );
});
