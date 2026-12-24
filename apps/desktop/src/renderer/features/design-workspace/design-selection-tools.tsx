import { Layers, SlidersHorizontal, Sparkles } from "lucide-react";
import { memo, useCallback, useLayoutEffect, useMemo, useRef, type RefObject } from "react";
import { useShallow } from "zustand/react/shallow";

import { matchesShortcutLetter } from "../../shared/lib/shortcut-letter";
import { getLastInputModality } from "../../shared/ui/overlay-focus";
import { IconButton, Toolbar, Tooltip } from "../../shared/ui/primitives";
import { observeDesignCanvasPaint, readDesignCanvasFrameBounds } from "./design-canvas-camera";
import { measureDesignCanvasInsets } from "./design-canvas-insets";
import type { DesignCanvasRect, DesignViewport } from "./design-canvas-math";
import { designSelectionTargetKey, type DesignSelectionTarget } from "./design-selected-targets";
import { designBoundsOf, placeDesignSelectionTools } from "./design-selection-placement";
import { useDesignRuntimeStore } from "./state/design-runtime-store";
import { designWorkspaceView, useDesignWorkspaceUiStore } from "./state/design-workspace-ui";

/** How long everything rests before the tools come back. */
const REST_AFTER_CAMERA_MS = 200;
const REST_AFTER_EDIT_MS = 300;
/** A press that moves less than this is a click. */
const DRAG_THRESHOLD = 3;
/** How often a held key's own rest is asked for again. */
const HELD_CHECK_MS = 100;
const EDGE = 8;
/** A placed component names itself under its outline; the tools go below. */
const COMPONENT_NAME_LINE = 24;
/** Chrome that comes and goes at the bottom, where the tools go without room. */
const PASSING_CHROME = "[data-design-canvas-ask], [data-design-agent-activity]";
/** Lies over a frame that can't be shown, with a button to try again. */
const FRAME_PROBLEM = "[data-design-frame-problem-surface]";
const FRAME_RETRY = "[data-design-frame-retry]";
/** Keys that act on the selection from the canvas, but on a tool from a tool. */
const TOOL_KEYS = new Set(["Enter", " ", "Tab", "ArrowUp", "ArrowDown", "Backspace", "Delete"]);

export type DesignSelectionPanel = "layers" | "style";

/** L opens Layers and S the style of the selection. ⇧S names the full panel,
 * which is where Style opens as well. */
export function designSelectionPanelShortcut(event: KeyboardEvent): DesignSelectionPanel | null {
  if (event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return null;
  // A closed select keeps its letters: they jump to an entry.
  if ((event.target as Element | null)?.closest('[role="combobox"]')) return null;
  if (matchesShortcutLetter(event, "s")) return "style";
  return !event.shiftKey && matchesShortcutLetter(event, "l") ? "layers" : null;
}

/** The panel shows one view at a time: asking for the one it shows closes it. */
export function toggleDesignSelectionPanel(workspaceId: string, panel: DesignSelectionPanel): void {
  const { propertiesOpen, layersDrawerOpen } = designWorkspaceView(workspaceId);
  const layers = panel === "layers";
  useDesignWorkspaceUiStore.getState().setPanels(workspaceId, propertiesOpen && layersDrawerOpen === layers
    ? { propertiesOpen: false } : { propertiesOpen: true, layersDrawerOpen: layers });
}

/** The part of an inline style that says where an outline or a frame is. */
function paintedPlace(element: HTMLElement): { place: string; size: string } {
  const { left, top, width, height, transform } = element.style;
  return { place: [left, top, transform].join(), size: [width, height].join() };
}

/** How many of these frames can't be shown. */
const problemsOf = (frames: readonly HTMLElement[]): number =>
  frames.filter((frame) => frame.querySelector(FRAME_PROBLEM)).length;

type CanvasFrame = DesignCanvasRect & { file: string; kind?: string };

export const DesignSelectionTools = memo(function DesignSelectionTools({
  workspaceId, viewport, world, frames, frameElement, targets, moving, agentWorking, askUnavailable, askOpen, onAsk,
}: {
  workspaceId: string;
  viewport: RefObject<HTMLDivElement>;
  world: RefObject<HTMLDivElement>;
  frames: readonly CanvasFrame[];
  frameElement(file: string): HTMLElement | undefined;
  /** Empty while the selection shows no tools: it stays mounted to follow a
   * press that selects and drags at once. */
  targets: readonly DesignSelectionTarget[];
  /** Held keys move the selection; only its outline's absence shows it. */
  moving: boolean;
  agentWorking: boolean;
  /** Why the agent can't be asked now. */
  askUnavailable: string | undefined;
  askOpen: boolean;
  onAsk(): void;
}) {
  const elementRef = useRef<HTMLDivElement>(null);
  const cameraRef = useRef<DesignViewport | null>(null);
  const shownPanel = useDesignWorkspaceUiStore((state) => {
    const view = state.byWorkspace[workspaceId];
    return view?.propertiesOpen ? (view.layersDrawerOpen ? "layers" : "style") : null;
  });
  const framesByFile = useMemo(() => new Map(frames.map((frame) => [frame.file, frame])), [frames]);
  // One rect per target; a layer without measured details has none yet.
  const layerRects = useDesignRuntimeStore(useShallow((state) => targets.map((target) => target.nodeId
    ? state.byWorkspace[workspaceId]?.frames[target.frame]?.detailsByNode[target.nodeId]?.rect
    : undefined)));
  /** The box around the rect of each member, or null until all are measured. */
  const boundsOf = (rectOf: (frame: CanvasFrame, nodeId: string | undefined, layer: DesignCanvasRect | undefined) => DesignCanvasRect) => {
    const rects: DesignCanvasRect[] = [];
    for (const [index, target] of targets.entries()) {
      const frame = framesByFile.get(target.frame), layer = layerRects[index];
      if (!frame || (target.nodeId && !layer)) return null;
      rects.push(rectOf(frame, target.nodeId, layer));
    }
    return designBoundsOf(rects);
  };
  const outlineOf = (file: string, nodeId: string) =>
    frameElement(file)?.querySelector<HTMLElement>(`[data-design-layout-owner="${CSS.escape(nodeId)}"]`) ?? undefined;

  const placeRef = useRef<() => boolean>(() => false);
  placeRef.current = () => {
    const element = elementRef.current, camera = cameraRef.current, canvas = viewport.current;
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
    const framed = targets.every((target) => framesByFile.get(target.frame)?.kind !== "text" &&
      (!target.nodeId || frameElement(target.frame)?.querySelector(FRAME_PROBLEM)));
    if (canvas.querySelector("[data-design-selection-identity]")) bounds.height += COMPONENT_NAME_LINE;
    const insets = measureDesignCanvasInsets(canvas);
    const place = placeDesignSelectionTools(bounds, framed ? "frame" : "layer",
      { width: element.offsetWidth, height: element.offsetHeight },
      { left: insets.left + EDGE, top: insets.top + EDGE,
        right: canvas.clientWidth - insets.right - EDGE, bottom: canvas.clientHeight - insets.bottom - EDGE },
      [...canvas.querySelectorAll(`${PASSING_CHROME}, ${FRAME_RETRY}`)].map((chrome) => inCanvas(chrome.getBoundingClientRect())),
    );
    if (place) element.style.transform = `translate(${place.x}px, ${place.y}px)`;
    return place !== null;
  };
  /** The painted elements of the selection: frames, and outlines of layers. */
  const paintedRef = useRef<() => HTMLElement[]>(() => []);
  paintedRef.current = () => targets.flatMap(({ frame, nodeId }) =>
    (nodeId ? outlineOf(frame, nodeId) : frameElement(frame)) ?? []);

  const problemsRef = useRef(0);
  const framesRef = useRef<() => HTMLElement[]>(() => []);
  framesRef.current = () => [...new Set(targets.map(({ frame }) => frame))].flatMap((file) => frameElement(file) ?? []);

  const restRef = useRef({ timer: 0, due: 0, pressed: false, dragging: false });
  const movingRef = useRef(moving);
  const watchRef = useRef<(() => void) | null>(null);
  const watchRoomRef = useRef<(() => void) | null>(null);
  const hide = useCallback(() => {
    const element = elementRef.current;
    if (!element) return;
    // The canvas keeps its keys when the tool that had the focus goes away.
    if (element.contains(document.activeElement)) viewport.current?.focus({ preventScroll: true });
    element.hidden = true;
  }, [viewport]);
  /** Whoever holds the selection settles it on release. */
  const settle = useCallback(() => {
    const rest = restRef.current, element = elementRef.current;
    if (rest.timer || rest.pressed || movingRef.current) return;
    viewport.current?.removeAttribute("data-design-selection-changing");
    if (!element) return;
    // Measured while laid out; without a place it leaves the page again.
    element.hidden = false;
    if (!placeRef.current()) hide();
    element.toggleAttribute("data-instant", getLastInputModality() === "keyboard");
    element.removeAttribute("data-aside");
    watchRef.current?.();
    watchRoomRef.current?.();
  }, [hide, viewport]);
  /** Puts the tools away now and back `delay` after the last call. The camera
   * calls this on every picture, so a running timer only gets a later time. */
  const stepAside = useCallback((delay: number) => {
    const rest = restRef.current, element = elementRef.current;
    if (!element?.hasAttribute("data-aside")) element?.setAttribute("data-aside", "");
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
  /** Names what changes for the canvas stylesheet, which shows a changing size. */
  const markChanging = useCallback((what: "place" | "size") =>
    viewport.current?.setAttribute("data-design-selection-changing", what), [viewport]);

  useLayoutEffect(() => {
    const canvas = viewport.current, element = elementRef.current, layer = world.current;
    if (!canvas || !element || !layer) return;
    const rest = restRef.current;

    let shown = { width: 0, height: 0 };
    const stopCamera = observeDesignCanvasPaint(layer, (camera, size) => {
      const before = cameraRef.current;
      const moved = before && (before.zoom !== camera.zoom || before.panX !== camera.panX || before.panY !== camera.panY ||
        shown.width !== size.width || shown.height !== size.height);
      cameraRef.current = camera;
      shown = size;
      if (moved) stepAside(REST_AFTER_CAMERA_MS);
    });

    let press: { id: number; x: number; y: number; what: "place" | "size" } | null = null;
    const down = (event: PointerEvent) => {
      if (!event.isPrimary || event.button !== 0 || !(event.target instanceof Element) || element.contains(event.target)) return;
      rest.pressed = true;
      press = { id: event.pointerId, x: event.clientX, y: event.clientY,
        what: event.target.closest("[data-design-resize-handles]") ? "size" : "place" };
    };
    const end = () => {
      if (!rest.pressed) return;
      press = null;
      rest.pressed = false;
      if (rest.dragging) {
        rest.dragging = false;
        stepAside(REST_AFTER_EDIT_MS);
      } else settle();
    };
    /** Blur is heard from every field on its way down; only the window's ends a press. */
    const blur = (event: FocusEvent) => { if (event.target === window) end(); };
    const move = (event: PointerEvent) => {
      if (!press || event.pointerId !== press.id) return;
      if (!(event.buttons & 1)) { end(); return; }
      if (rest.dragging || Math.hypot(event.clientX - press.x, event.clientY - press.y) < DRAG_THRESHOLD) return;
      rest.dragging = true;
      markChanging(press.what);
      stepAside(REST_AFTER_EDIT_MS);
    };
    const options = { capture: true, passive: true };
    canvas.addEventListener("pointerdown", down, options);
    window.addEventListener("pointermove", move, options);
    for (const name of ["pointerup", "pointercancel"]) window.addEventListener(name, end, options);
    window.addEventListener("blur", blur, options);

    // Floating chrome takes and gives back room without moving the camera.
    const room = new Set<Element>();
    const roomObserver = new ResizeObserver(() => settle());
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
      if (!what || rest.dragging) return;
      markChanging(what);
      stepAside(REST_AFTER_EDIT_MS);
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
        ...canvas.closest("[data-design-workspace-surface]")?.querySelectorAll("[data-design-floating-panel]") ?? [],
        ...canvas.querySelectorAll(PASSING_CHROME),
      ]);
      for (const element of room) if (!chrome.has(element)) { room.delete(element); roomObserver.unobserve(element); }
      for (const element of chrome) if (!room.has(element)) { room.add(element); roomObserver.observe(element); }
    };
    return () => {
      stopCamera();
      roomObserver.disconnect();
      paintObserver.disconnect();
      problemObserver.disconnect();
      watchRef.current = watchRoomRef.current = null;
      window.clearTimeout(rest.timer);
      Object.assign(rest, { timer: 0, due: 0, pressed: false, dragging: false });
      canvas.removeAttribute("data-design-selection-changing");
      canvas.removeEventListener("pointerdown", down, options);
      window.removeEventListener("pointermove", move, options);
      for (const name of ["pointerup", "pointercancel"]) window.removeEventListener(name, end, options);
      window.removeEventListener("blur", blur, options);
    };
  }, [markChanging, settle, stepAside, viewport, world]);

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
  const selectionRef = useRef("");
  useLayoutEffect(() => {
    const selected = selectionRef.current !== selection;
    selectionRef.current = selection;
    if (selected && restRef.current.pressed && !restRef.current.dragging) hide();
    else settle();
  }, [agentWorking, askOpen, height, hide, selection, settle, width, x, y]);
  // React may have replaced an outline without moving it.
  useLayoutEffect(() => { watchRef.current?.(); });

  return (
    <Toolbar
      ref={elementRef}
      hidden
      aria-label="Selection tools"
      data-design-controls=""
      data-design-selection-tools=""
      // A click leaves the keyboard with the canvas.
      onMouseDown={(event) => event.preventDefault()}
      onKeyDown={(event) => { if (TOOL_KEYS.has(event.key)) event.stopPropagation(); }}
      className="z-chrome ease-standard data-instant:transition-none data-aside:pointer-events-none data-aside:opacity-0 data-aside:transition-none absolute top-0 left-0 transition-opacity duration-fast motion-reduce:transition-none"
    >
      <Tooltip label="Layers" shortcut="L" side="bottom">
        <IconButton size="dense" label="Layers" aria-pressed={shownPanel === "layers"} aria-keyshortcuts="L"
          onClick={() => toggleDesignSelectionPanel(workspaceId, "layers")}>
          <Layers />
        </IconButton>
      </Tooltip>
      <Tooltip label="Style" shortcut="S" side="bottom">
        <IconButton size="dense" label="Style" aria-pressed={shownPanel === "style"} aria-keyshortcuts="S"
          onClick={() => toggleDesignSelectionPanel(workspaceId, "style")}>
          <SlidersHorizontal />
        </IconButton>
      </Tooltip>
      <Tooltip label={askUnavailable ?? "Ask agent"} shortcut={askUnavailable ? undefined : "⌘L"} side="bottom">
        <IconButton size="dense" label="Ask agent" aria-pressed={askOpen} aria-keyshortcuts="Meta+L"
          aria-disabled={askUnavailable ? true : undefined} onClick={() => { if (!askUnavailable) onAsk(); }}>
          <Sparkles />
        </IconButton>
      </Tooltip>
    </Toolbar>
  );
});
