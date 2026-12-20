import { frameKeyboard, sceneTransform, sceneBounds, type FrameCommit } from "./design-scene-geometry";
import type { DesignResizeHandle } from "./design-canvas-math";
import { paintDesignCanvasCamera } from "./design-canvas-camera";
import { resolveDesignSelectionShortcut } from "./design-selection-shortcuts";
import type { DesignDrawingTool } from "./design-canvas-controls";
import { matchesShortcutLetter } from "../../shared/lib/shortcut-letter";
import { measuredDesignDrop } from "./design-canvas-editing";
import type { DesignLayer, DesignLayerPatch, DesignLayers } from "@zeros/protocol/cloud-design";
import { SceneSheetCache } from "./design-scene-cache";
import { DESIGN_SELECTION_NODE_LIMIT } from "@zeros/protocol/design-runtime";
import { measureDesignCanvasInsets } from "./design-canvas-insets";
import {
  bindDesignCanvasWheel, designCameraActions, designCameraShortcut,
  panDesignViewport, wheelDesignViewport, zoomVisibleCanvas, type DesignZoomRequest,
} from "./design-canvas-navigation";
import { fitDesignRects, zoomDesignViewportAtPoint,
  type DesignCanvasRect, type DesignViewport } from "./design-canvas-math";
import { DesignScene, scenePoint, type SceneFrame } from "./design-scene";
import { DesignScenePictures, type ScenePictureReader, type SceneSheetReader } from "./design-scene-pictures";
import type { DesignCanvasZoomActions } from "./design-workspace-types";

const CAMERA_REST_MS = 150;
const DENSE_PAGE_THRESHOLD = 64;
const MAX_CANVAS_PIXELS = 4_000_000;
type Point = { x: number; y: number };
type PageTool = DesignDrawingTool | "note" | "live";
type Tool = "select" | "hand" | PageTool;
type LayerSelection = {
  frameId: string;
  document: DesignLayers;
  layer?: DesignLayer;
  rect?: DesignCanvasRect;
  move?: Point;
  selectedLayers?: DesignLayer[];
  typing?: boolean;
  delta?: Point;
  moveGroup?(delta: Point): void;
  select(nodeId: string, move?: Point, additive?: boolean): void;
  draw?(hit: DesignLayer, tool: DesignDrawingTool, start: Point, end?: Point): void;
  historyKey(event: KeyboardEvent): void;
  nest(input: NonNullable<DesignLayerPatch["transfer"]> & { nodeId: string }): void;
};
type LayerDrag = {
  group?: boolean;
  layer: DesignLayer; document: DesignLayers; start?: Point; move?: Point;
  resolve?: ReturnType<typeof measuredDesignDrop>;
  drop?: ReturnType<NonNullable<ReturnType<typeof measuredDesignDrop>>>;
};

type Drawing = { layer: DesignLayer; document: DesignLayers; tool: DesignDrawingTool; frame: SceneFrame };
type Transform = { layers?: DesignLayer[]; move: ReturnType<typeof sceneTransform>; copy: boolean; frames: SceneFrame[];
  preview?: ReturnType<ReturnType<typeof sceneTransform>> };
type Drag = { copyLayer?: boolean; handle?: DesignResizeHandle; transform?: Transform; pageTool?: PageTool; drawing?: Drawing; layer?: LayerDrag; id: number; start: Point; clientX: number; clientY: number; view: DesignViewport; pan: boolean; additive: boolean; moved: boolean };

export interface SceneView {
  held?: { file: string; image: HTMLImageElement };
  playback?: { file: string; image?: HTMLImageElement; stop(): void };
  world?: HTMLDivElement | null;
  hasItems?: boolean;
  fitCreated?: string;
  viewportSize?: { width: number; height: number };
  place?(tool: PageTool, start: Point, end?: Point): void;
  clearItem?(): void;
  panning?: boolean;
  camera?: DesignViewport;
  sheets?: SceneSheetCache;
  selection: string[];
  tool: Tool;
  lockSelection?: boolean;
  advanced?: boolean;
  frames?: FrameCommit;
  layerHandles?: HTMLDivElement | null;
  resizeLayers?: import("./design-workspace-client").DesignStyleClient["onCommitStyles"];
  handles?: HTMLDivElement | null;
  resize?(event: PointerEvent, handle: DesignResizeHandle): void;
  editing?: LayerSelection;
  measurements?: HTMLDivElement | null;
  textHost?: HTMLDivElement | null;
}

export interface SceneStatus {
  zoom: number;
  selection: readonly string[];
  busy: boolean;
  failed: boolean;
  tool: Tool;
}

function rectangle(a: Point, b: Point) {
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y) };
}

export function attachDesignScene(canvas: HTMLCanvasElement, scene: DesignScene, state: SceneView,
  read: ScenePictureReader, publish: (status: SceneStatus) => void, readSheet?: SceneSheetReader, reveal?: () => void) {
  const context = canvas.getContext("2d");
  const events = new AbortController();
  const options = { signal: events.signal };
  const size = { width: 0, height: 0 };
  let ratio = 1;
  let animation: number | undefined, rest: ReturnType<typeof setTimeout> | undefined;
  let marquee: DesignCanvasRect | undefined, drag: Drag | undefined;
  let space = false, generation = 0;
  let opening = !state.camera;
  let hovered: SceneFrame | undefined;
  let distance: SceneFrame | undefined;
  let previous: SceneStatus | undefined;
  let overview: DesignViewport | undefined;
  const pictures = new DesignScenePictures(read, requestPaint, readSheet, undefined, undefined,
    readSheet ? state.sheets ??= new SceneSheetCache() : undefined);
  const colors = () => {
    const style = getComputedStyle(canvas);
    const color = (token: string) => style.getPropertyValue(token).trim();
    return { text: color("--fg2"), selection: color("--design-selection-stroke"), placeholder: color("--bg3"),
      background: color("--bg1"), border: color("--border3"), error: color("--red-text"), font: style.fontFamily };
  };
  let palette = colors();

  function revealCanvas() {
    reveal?.();
    reveal = undefined;
  }

  const selectedFrames = () => state.selection.map(id => scene.byFile.get(id)).filter((f): f is SceneFrame => !!f);
  function paint() {
    animation = undefined;
    const view = state.camera;
    if (!view || !context) return;
    const { zoom, panX, panY } = view;
    if (state.world && (state.hasItems || state.world.childElementCount)) {
      paintDesignCanvasCamera(state.world, view, !!drag || rest !== undefined, size);
      state.world.style.setProperty("--design-canvas-zoom", String(zoom));
      state.world.style.setProperty("--design-canvas-inverse-zoom", String(1 / zoom));
    }
    // The complete page already fits in this backing store. Move only the
    // painted content, leaving the event target fixed. Never slide clipped
    // frames, a hover label or a marquee into the viewport.
    if (!state.held && !state.playback && !state.editing && overview?.zoom === zoom && (rest !== undefined || drag?.pan) && !hovered && !marquee) {
      canvas.style.objectPosition = `${panX - overview.panX}px ${panY - overview.panY}px`;
      return;
    }
    if (canvas.style.objectPosition) canvas.style.objectPosition = "";
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    context.clearRect(0, 0, size.width, size.height);
    const frames = scene.visible(view, size);
    if (state.playback && !frames.some(frame => frame.file === state.playback?.file)) state.playback.stop();
    const transform = drag?.transform;
    const preview = transform?.layers ? undefined : transform?.preview;
    const selection = new Set(state.selection);
    if (state.handles && selection.size) {
      const members = selectedFrames();
      const bounds = sceneBounds(members);
      state.handles.style.transform = `translate(${panX + bounds.x * zoom}px, ${panY + bounds.y * zoom}px) scale(${zoom})`;
      state.handles.style.setProperty("--design-canvas-inverse-zoom", String(1 / zoom));
      state.handles.style.visibility = drag || rest !== undefined ? "hidden" : "";
    }
    const dense = frames.length > DENSE_PAGE_THRESHOLD;
    let complete = dense && !hovered && !marquee && frames.length === scene.frames.length;
    let failed = false;
    context.font = '12px ' + palette.font;
    const painting = preview
      ? [...frames.filter(f => transform?.copy || !preview.projected.has(f.file)), ...preview.projected.values()] : frames;
    for (const frame of painting) {
      const x = panX + frame.x * zoom, y = panY + frame.y * zoom;
      const width = frame.width * zoom, height = frame.height * zoom;
      if (complete && (x < 2 || y < 24 || x + width > size.width - 2 || y + height > size.height - 2)) complete = false;
      const bitmap = (state.held?.file === frame.file && state.held.image) || (state.playback?.file === frame.file && state.playback.image) || pictures.get(frame.file);
      const error = pictures.error(frame.file);
      failed ||= error;
      const selected = selection.has(frame.file);
      if (bitmap) {
        context.drawImage(bitmap, x, y, width, height);
        if (reveal) revealCanvas();
      }
      else {
        context.fillStyle = palette.placeholder;
        context.fillRect(x, y, width, height);
      }
      context.strokeStyle = selected || frame === hovered ? palette.selection : error ? palette.error : palette.border;
      context.lineWidth = selected ? 2 : 1;
      context.strokeRect(x, y, width, height);
      if (width >= (dense ? 128 : 32)) {
        context.fillStyle = selected ? palette.selection : palette.text;
        context.fillText(frame.title || frame.file, x, y - 7, width);
      }
    }
    if (distance && !drag && selection.size === 1 && !selection.has(distance.file)) {
      const source = selectedFrames()[0];
      if (source) {
        context.fillStyle = palette.selection;
        for (const axis of ["x", "y"] as const) {
          const horizontal = axis === "x", dim = horizontal ? "width" : "height";
          const [before, after] = source[axis] < distance[axis] ? [source, distance] : [distance, source];
          const from = before[axis] + before[dim];
          const gap = after[axis] - from;
          if (gap <= 0) continue;
          const x = panX + (horizontal ? from : source.x + source.width / 2) * zoom;
          const y = panY + (horizontal ? source.y + source.height / 2 : from) * zoom;
          const width = horizontal ? gap * zoom : 1, height = horizontal ? 1 : gap * zoom;
          context.fillRect(x, y, width, height);
          context.fillText(String(Math.round(gap)), x + width / 2 + 3, y + height / 2 - 4);
        }
      }
    }
    if (preview) {
      context.fillStyle = palette.selection;
      if (preview.guides.x !== undefined) context.fillRect(panX + preview.guides.x * zoom, 0, 1, size.height);
      if (preview.guides.y !== undefined) context.fillRect(0, panY + preview.guides.y * zoom, size.width, 1);
    }
    const editing = state.editing;
    const activeFrame = editing && scene.byFile.get(editing.frameId);
    const box = (drag?.layer?.layer ?? editing?.layer)?.box;
    if (activeFrame && state.textHost) {
      state.textHost.style.transform = `translate(${panX + activeFrame.x * zoom}px, ${panY + activeFrame.y * zoom}px) scale(${zoom})`;
      state.textHost.style.setProperty("--design-canvas-inverse-zoom", String(1 / zoom));
    } else if (activeFrame && editing?.selectedLayers?.length && (!drag?.layer || drag.layer.group)) {
      const delta = drag?.layer?.move ?? editing.delta;
      context.strokeStyle = palette.selection;
      context.lineWidth = 2;
      const layers = editing.selectedLayers.map(layer => transform?.preview?.projected.get(layer.id) ?? layer.box).filter((box): box is NonNullable<typeof box> => !!box);
      if (layers.length && state.layerHandles) {
        const bounds = sceneBounds(layers);
        const host = state.layerHandles;
        host.style.width = bounds.width + "px";
        host.style.height = bounds.height + "px";
        host.style.transform = `translate(${panX + (activeFrame.x + bounds.x + (delta?.x ?? 0)) * zoom}px, ${panY + (activeFrame.y + bounds.y + (delta?.y ?? 0)) * zoom}px) scale(${zoom})`;
        host.style.setProperty("--design-canvas-inverse-zoom", String(1 / zoom));
      }
      for (const box of layers)
        context.strokeRect(panX + (activeFrame.x + box.x + (delta?.x ?? 0)) * zoom, panY + (activeFrame.y + box.y + (delta?.y ?? 0)) * zoom,
          box.width * zoom, box.height * zoom);
    } else if (box && activeFrame) {
      const move = drag?.layer ? drag.layer.move ?? drag.layer.start : editing?.move;
      const x = box.x + (move && box.offset ? move.x - box.offset.x : 0);
      const y = box.y + (move && box.offset ? move.y - box.offset.y : 0);
      const overlay = state.measurements;
      if (overlay) {
        overlay.hidden = !!drag?.layer;
        overlay.toggleAttribute("data-design-camera-gesture", rest !== undefined || !!drag);
        overlay.style.transform = `translate(${panX + (activeFrame.x + x) * zoom}px, ${panY + (activeFrame.y + y) * zoom}px) scale(${zoom})`;
        overlay.style.setProperty("--design-canvas-zoom", String(zoom));
        overlay.style.setProperty("--design-canvas-inverse-zoom", String(1 / zoom));
      }
      context.strokeStyle = palette.selection;
      context.lineWidth = 2;
      context.strokeRect(panX + (activeFrame.x + x) * zoom, panY + (activeFrame.y + y) * zoom,
        (editing?.rect?.width ?? box.width) * zoom, (editing?.rect?.height ?? box.height) * zoom);
    }
    if (drag?.layer?.drop && activeFrame) {
      const rect = drag.layer.drop.rect;
      context.strokeRect(panX + (activeFrame.x + rect.x) * zoom, panY + (activeFrame.y + rect.y) * zoom,
        rect.width * zoom, rect.height * zoom);
    }
    overview = complete && !editing ? { ...view } : undefined;
    if (hovered) {
      // At overview scale a label inside each frame would be illegible.
      const title = hovered.title || hovered.file;
      const width = Math.min(size.width - 16, context.measureText(title).width + 16);
      const x = Math.max(8, Math.min(panX + hovered.x * zoom, size.width - width - 8));
      const y = Math.max(8, panY + hovered.y * zoom - 30);
      context.fillStyle = palette.background;
      context.fillRect(x, y, width, 24);
      context.strokeStyle = palette.border;
      context.lineWidth = 1;
      context.strokeRect(x, y, width, 24);
      context.fillStyle = palette.text;
      context.fillText(title, x + 8, y + 16, width - 16);
    }
    if (marquee) {
      const { x, y, width, height } = marquee;
      context.fillStyle = context.strokeStyle = palette.selection;
      context.globalAlpha = 0.12;
      context.fillRect(x, y, width, height);
      context.globalAlpha = 1;
      context.lineWidth = 1;
      context.strokeRect(x, y, width, height);
    }
    report(zoom, failed);
  }

  function report(zoom: number, failed: boolean) {
    if (drag || rest !== undefined) return;
    const { selection: files, tool } = state;
    if (previous?.zoom === zoom && previous.selection === files && previous.tool === tool &&
        previous.busy === pictures.busy && previous.failed === failed) return;
    previous = { zoom, selection: files, busy: pictures.busy, failed, tool };
    publish(previous);
  }

  function requestPaint() {
    if (animation === undefined && !events.signal.aborted) animation = requestAnimationFrame(paint);
  }

  function settle() {
    invalidateBounds();
    wheel.arm();
    if (rest !== undefined) clearTimeout(rest);
    rest = undefined;
    if (!drag && state.camera && size.width && size.height) {
      const priority = opening && !state.selection.length && scene.frames.length
        ? [scene.frames[0]!.file] : state.selection;
      const items = scene.demand(state.camera, size, priority, ratio, !!readSheet);
      pictures.demand(items, generation, {
        opening, nearby: readSheet ? scene.nearby(state.camera, size, items) : [],
      });
      opening = false;
      // Keep the busy region continuous across the catalog → pixels handoff.
      if (pictures.busy) report(state.camera.zoom, previous?.failed ?? false);
    }
    requestPaint();
  }

  function move(view: DesignViewport) {
    revealCanvas();
    hovered = distance = undefined;
    state.camera = view;
    if (rest === undefined) pictures.pause();
    clearTimeout(rest);
    rest = setTimeout(settle, CAMERA_REST_MS);
    requestPaint();
  }

  const insets = () => measureDesignCanvasInsets(canvas.closest<HTMLElement>("[data-design-canvas-area]"));
  function fit(frames: readonly DesignCanvasRect[]) {
    revealCanvas();
    const next = fitDesignRects(frames, size, undefined, insets());
    if (next) { hovered = undefined; state.camera = next; settle(); }
  }
  function zoomTo(zoom: DesignZoomRequest) {
    if (state.camera) move(zoomVisibleCanvas(state.camera, zoom, size, insets()));
  }
  const actions: DesignCanvasZoomActions = designCameraActions(zoomTo, {
    zoomToFit: () => fit(scene.frames),
    zoomToSelection: () => fit(state.selection.length ? state.selection.map(file => scene.byFile.get(file)!) : scene.frames),
    revealFrames: ({ files }) => {
      if (state.lockSelection) return;
      state.selection = files.filter(file => scene.byFile.has(file)).slice(0, DESIGN_SELECTION_NODE_LIMIT);
      actions.zoomToSelection();
    },
  });

  function resize() {
    const width = canvas.clientWidth, height = canvas.clientHeight;
    if (!width || !height || (size.width === width && size.height === height)) return;
    hovered = undefined;
    overview = undefined;
    if (state.camera && size.width) {
      state.camera.panX += (width - size.width) / 2;
      state.camera.panY += (height - size.height) / 2;
    }
    state.viewportSize = { width, height };
    size.width = width;
    size.height = height;
    ratio = Math.min(window.devicePixelRatio || 1, Math.sqrt(MAX_CANVAS_PIXELS / (width * height)));
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    const created = state.fitCreated && scene.byFile.get(state.fitCreated);
    state.fitCreated = undefined;
    if (created) state.camera = fitDesignRects([created], size, undefined, insets()) ?? state.camera;
    if (!state.camera) {
      const first = scene.frames[0]!;
      const fitted = fitDesignRects(scene.frames, size, 48) ?? { zoom: 1, panX: 0, panY: 0 };
      // On a large page, begin at a readable neighbourhood rather than a wall of tiny frames.
      if (fitted.zoom < 0.25) state.camera = { zoom: 0.25, panX: 56 - first.x / 4, panY: 72 - first.y / 4 };
      else state.camera = fitted.zoom > 1 ? zoomDesignViewportAtPoint(fitted, 1, { x: width / 2, y: height / 2 }) : fitted;
    }
    settle();
  }

  const point = (event: MouseEvent) => {
    const bounds = canvas.getBoundingClientRect();
    return { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
  };
  let wheelBounds: DOMRect | undefined;
  const invalidateBounds = () => { wheelBounds = undefined; };
  window.addEventListener("resize", invalidateBounds, options);
  window.addEventListener("scroll", invalidateBounds, { ...options, capture: true });
  const viewport = canvas.parentElement?.hasAttribute("data-design-scene") ? canvas.parentElement : canvas;
  const wheel = bindDesignCanvasWheel(viewport, () => !!drag || !state.camera, event => {
    if (!state.camera) return;
    wheelBounds ??= canvas.getBoundingClientRect();
    move(wheelDesignViewport(state.camera, event, size, wheelBounds));
  });

  function cursor() {
    state.panning = !!drag?.pan || space || state.tool === "hand";
    if (space || state.tool !== "select") hover();
    canvas.style.cursor = drag?.pan ? "grabbing" : space || state.tool === "hand" ? "grab"
      : state.tool === "select" ? "default" : "crosshair";
  }

  function setTool(tool: Tool) {
    state.tool = tool;
    cursor();
    canvas.focus({ preventScroll: true });
    if (state.camera) report(state.camera.zoom, previous?.failed ?? false);
    requestPaint();
  }
  function cancelDrag() {
    const id = drag?.id;
    drag = undefined;
    marquee = undefined;
    if (id !== undefined && canvas.hasPointerCapture(id)) canvas.releasePointerCapture(id);
    cursor();
    settle();
  }
  function hover(frame?: SceneFrame, peer?: SceneFrame) {
    if (hovered === frame && distance === peer) return;
    distance = peer;
    hovered = frame;
    requestPaint();
  }
  canvas.addEventListener("pointerleave", () => hover(), options);
  function beginPointer(event: PointerEvent, handle?: DesignResizeHandle) {
    revealCanvas();
    if (drag || !state.camera || event.button > 1) return;
    const pan = space || state.tool === "hand" || event.button === 1;
    const start = point(event);
    let drawing: Drawing | undefined;
    let layer: LayerDrag | undefined;
    const editing = state.editing;
    if (!pan && editing?.typing) {
      canvas.focus({ preventScroll: true });
      return;
    }
    if (!pan && !state.lockSelection) state.clearItem?.();
    const pageTool = !pan && state.place && state.tool !== "select" && state.tool !== "hand" &&
      (!editing || state.tool === "note" || state.tool === "live") ? state.tool : undefined;
    if (!pan && editing && !pageTool && !handle) {
      const hit = scenePoint(state.camera, start);
      const frame = scene.hit(hit);
      if (frame?.file === editing.frameId) {
        let selected: DesignLayer | undefined;
        for (const candidate of editing.document.layers) {
          const box = candidate.box;
          if (!box || (state.lockSelection && candidate !== editing.layer)) continue;
          const move = candidate === editing.layer && editing.move;
          const x = hit.x - frame.x - box.x - (move && box.offset ? move.x - box.offset.x : 0);
          const y = hit.y - frame.y - box.y - (move && box.offset ? move.y - box.offset.y : 0);
          if (x >= 0 && y >= 0 && x < box.width && y < box.height && (!selected?.box || box.order >= selected.box.order))
            selected = candidate;
        }
        if (editing.moveGroup && !event.shiftKey && state.tool === "select") {
          const member = editing.selectedLayers?.find(({ box }) => {
            const x = hit.x - frame.x - (editing.delta?.x ?? 0);
            const y = hit.y - frame.y - (editing.delta?.y ?? 0);
            return box && x >= box.x && x < box.x + box.width && y >= box.y && y < box.y + box.height;
          });
          if (member) {
            selected = member;
            layer = { layer: member, document: editing.document, group: true, start: editing.delta ?? { x: 0, y: 0 } };
          }
        }
        if (!selected) return;
        if (editing.draw && state.tool !== "select" && state.tool !== "hand" && state.tool !== "live" && state.tool !== "note")
          drawing = { layer: selected, document: editing.document, tool: state.tool, frame };
        else if (!layer) layer = { layer: selected, document: editing.document,
          start: selected === editing.layer && editing.move ? editing.move : selected.box?.offset };
      }
    }
    if (!pan && state.tool !== "select" && !drawing && !pageTool) return;
    if (state.lockSelection && !pan && !layer) return;
    event.preventDefault();
    canvas.focus({ preventScroll: true });
    hover();
    canvas.setPointerCapture(event.pointerId);
    let transform: Transform | undefined;
    if (!pan && !editing && !pageTool && state.frames && !event.metaKey && !event.ctrlKey) {
      const hit = scene.hit(scenePoint(state.camera, start));
      const members = handle ? selectedFrames() : hit ? state.selection.includes(hit.file) ? selectedFrames() : [hit] : [];
      if (members.length) transform = { frames: members, move: sceneTransform(scene, members, handle), copy: !handle && event.altKey };
    }
    if (handle && editing && state.resizeLayers && editing.selectedLayers?.length) {
      const layers = editing.selectedLayers;
      const frames = layers.map((l, z) => ({ ...l.box!, title: l.title, file: l.id, z }));
      if (!layers.every(l => l.box?.offset)) { canvas.releasePointerCapture(event.pointerId); return; }
      transform = { frames, layers, copy: false, move: sceneTransform(scene, frames, handle) };
    }
    drag = { copyLayer: state.advanced && event.altKey && !!layer, handle, transform, id: event.pointerId, start, layer, drawing, pageTool, clientX: event.clientX, clientY: event.clientY, view: state.camera, moved: false,
      pan, additive: event.shiftKey || event.metaKey || event.ctrlKey };
    cursor();
  }
  state.resize = beginPointer;
  canvas.addEventListener("pointerdown", beginPointer, options);
  if (viewport !== canvas) viewport.addEventListener("pointerdown", event => {
    const target = event.target;
    if (!(target instanceof Element) || !state.measurements?.contains(target)) return;
    const pan = space || state.tool === "hand" || event.button === 1;
    if (!pan && state.tool === "select" && (!target.hasAttribute("data-design-padding-band") || event.altKey)) return;
    // Spacing handles sit above the picture. Plain presses on the band and
    // hand gestures belong to the canvas, even when a handle was hit first.
    event.stopPropagation();
    beginPointer(event);
  }, { ...options, capture: true });
  canvas.addEventListener("pointermove", event => {
    if (!drag && state.camera && rest === undefined && !space && state.tool === "select") {
      const hit = scene.hit(scenePoint(state.camera, point(event)));
      hover(hit && hit.width * state.camera.zoom < 128 ? hit : undefined, state.frames && event.altKey ? hit : undefined);
      return;
    }
    if (!drag || drag.id !== event.pointerId) return;
    const dx = event.clientX - drag.clientX, dy = event.clientY - drag.clientY;
    if (!drag.moved && Math.hypot(dx, dy) < 3) return;
    if (!drag.moved && drag.layer && !drag.layer.group && !state.lockSelection && drag.layer.start)
      drag.layer.resolve = measuredDesignDrop(drag.layer.document, drag.layer.layer.id, drag.view.zoom);
    drag.moved = true;
    if (drag.pan) move(panDesignViewport(drag.view, dx, dy));
    else if (drag.transform) {
      if ((!state.frames && !state.resizeLayers) || state.lockSelection) return cancelDrag();
      drag.transform.preview = drag.transform.move(dx / drag.view.zoom, dy / drag.view.zoom, drag.view.zoom, event);
      requestPaint();
    }
    else if (drag.layer) {
      const origin = drag.layer.start;
      const target = state.editing && scene.byFile.get(state.editing.frameId);
      const box = drag.layer.layer.box;
      if (drag.layer.resolve && target && box) {
        const point = scenePoint(drag.view, { x: drag.start.x + dx, y: drag.start.y + dy });
        drag.layer.drop = event.metaKey || event.ctrlKey ? null : drag.layer.resolve(
          { x: point.x - target.x, y: point.y - target.y },
          { x: box.x + dx / drag.view.zoom, y: box.y + dy / drag.view.zoom });
      }
      if (origin) drag.layer.move = { x: origin.x + Math.round(dx / drag.view.zoom), y: origin.y + Math.round(dy / drag.view.zoom) };
      requestPaint();
    }
    else { marquee = rectangle(drag.start, { x: drag.start.x + dx, y: drag.start.y + dy }); requestPaint(); }
  }, options);
  canvas.addEventListener("pointerup", event => {
    if (!drag || drag.id !== event.pointerId) return;
    if (drag.handle && !drag.transform?.preview) return cancelDrag();
    if (drag.transform?.layers && drag.transform.preview && state.resizeLayers && !state.lockSelection) {
      const projected = drag.transform.preview.projected;
      const members = drag.transform.layers;
      void state.resizeLayers({}, (id): Record<string, string | null> => {
        const before = members.find(item => item.id === id)?.box;
        const after = projected.get(id);
        if (!before?.offset || !after) return {};
        return { width: after.width + "px", height: after.height + "px",
          translate: (before.offset.x + after.x - before.x) + "px " + (before.offset.y + after.y - before.y) + "px" };
      });
    } else if (drag.transform?.preview && !state.lockSelection && state.frames) {
      const { frames, preview, copy } = drag.transform;
      state.selection = frames.map(f => f.file);
      if (copy || preview.changes.some(({ id }) => {
        const a = scene.byFile.get(id)!, b = preview.projected.get(id)!;
        return a.x !== b.x || a.y !== b.y || a.width !== b.width || a.height !== b.height;
      })) state.frames({ kind: "frames", changes: preview.changes, ...(copy ? { operation: "duplicate" } : {}) });
    } else if (drag.pageTool) {
      if (state.place && state.tool === drag.pageTool && !state.lockSelection)
        state.place(drag.pageTool, scenePoint(drag.view, drag.start), drag.moved ? scenePoint(drag.view, point(event)) : undefined);
      state.tool = "select";
    } else if (drag.drawing) {
      const { document, frame, layer, tool } = drag.drawing;
      if (state.editing?.document === document && state.editing.draw && state.tool === tool) {
        const toFrame = (pt: Point) => {
          const world = scenePoint(drag!.view, pt);
          return { x: world.x - frame.x, y: world.y - frame.y };
        };
        state.editing.draw(layer, tool, toFrame(drag.start), drag.moved ? toFrame(point(event)) : undefined);
      }
      state.tool = "select";
    } else if (drag.layer) {
      if (state.editing?.document === drag.layer.document) {
        const drop = drag.layer.drop;
        if (drag.copyLayer && drag.layer.move && !drag.layer.group && !state.lockSelection) {
          const { layer, document, move } = drag.layer;
          const parent = document.layers.slice(0, document.layers.indexOf(layer)).reverse().find(l => l.depth < layer.depth);
          if (parent) state.editing.nest({ nodeId: layer.id, parentId: parent.id, duplicate: "copy-" + crypto.randomUUID(),
            styles: { translate: move.x + "px " + move.y + "px" } });
        } else if (drag.layer.group && drag.layer.move) state.editing.moveGroup?.(drag.layer.move);
        else if (drop && !event.metaKey && !event.ctrlKey && !state.lockSelection) {
          state.editing.nest({ nodeId: drag.layer.layer.id, parentId: drop.parentId, beforeId: drop.beforeId, styles: drop.styles });
        } else state.editing.select(drag.layer.layer.id, drag.layer.move, event.shiftKey && !drag.moved);
      }
    } else if (!drag.pan && !state.lockSelection) {
      const previous = drag.additive ? state.selection : [];
      const start = scenePoint(drag.view, drag.start);
      if (drag.moved) state.selection = scene.select(rectangle(start, scenePoint(drag.view, point(event))), previous);
      else {
        const hit = scene.hit(start);
        state.selection = !hit ? previous : previous.includes(hit.file) ? previous.filter(file => file !== hit.file)
          : [...previous, hit.file].slice(0, DESIGN_SELECTION_NODE_LIMIT);
      }
    }
    cancelDrag();
  }, options);
  canvas.addEventListener("pointercancel", () => { if (drag) cancelDrag(); }, options);
  canvas.addEventListener("lostpointercapture", () => { if (drag) cancelDrag(); }, options);
  canvas.addEventListener("dblclick", event => {
    if (state.tool === "select" && state.camera && scene.hit(scenePoint(state.camera, point(event)))) actions.zoomToSelection();
  }, options);
  canvas.addEventListener("keydown", event => {
    if (resolveDesignSelectionShortcut(event, false, !!state.editing?.layer) === "copy") {
      // Keep native Copy, but don't let the shell queue a competing path
      // write while the canvas is publishing its selection token.
      event.stopPropagation();
      return;
    }
    if (state.frames && !state.editing && !state.lockSelection && !drag) {
      frameKeyboard(event, selectedFrames(), state.frames);
      if (event.defaultPrevented) return;
    }
    state.editing?.historyKey(event);
    if (event.isComposing || event.altKey || event.metaKey || event.ctrlKey) return;
    if (state.place && event.shiftKey && !drag && matchesShortcutLetter(event, "n")) {
      setTool("note");
      event.preventDefault();
      return;
    }
    if ((state.editing?.draw || state.place) && !event.shiftKey && !drag) {
      const tool = matchesShortcutLetter(event, "f") ? "frame" : matchesShortcutLetter(event, "t") ? "text"
        : matchesShortcutLetter(event, "r") ? "rectangle" : undefined;
      if (tool) {
        setTool(tool);
        event.preventDefault();
        event.stopPropagation();
        return;
      }
    }
    const shortcut = designCameraShortcut(event);
    switch (shortcut ?? event.code) {
      case "Space": space = true; cursor(); break;
      case "Escape":
        if (drag) { cancelDrag(); break; }
        if (state.playback) { state.playback.stop(); break; }
        if (state.tool !== "select") state.tool = "select";
        else if (!state.lockSelection) state.selection = [];
        cancelDrag();
        break;
      case "Equal": case "NumpadAdd": actions.zoomIn(); break;
      case "Minus": case "NumpadSubtract": actions.zoomOut(); break;
      case "actual": actions.zoomTo(1); break;
      case "fit": actions.zoomToFit(); break;
      case "selection": actions.zoomToSelection(); break;
      case "hand": case "select":
        state.tool = shortcut === "hand" ? "hand" : "select";
        cursor(); requestPaint(); break;
      default: return;
    }
    event.preventDefault();
    event.stopPropagation();
  }, options);
  canvas.addEventListener("keyup", event => { if (!event.altKey && distance) hover(); if (event.code === "Space") { space = false; cursor(); } }, options);
  canvas.addEventListener("blur", () => { space = false; if (drag) cancelDrag(); cursor(); }, options);
  const observer = new ResizeObserver(resize);
  observer.observe(canvas);
  resize();
  cursor();
  return {
    actions,
    fit,
    requestPaint,
    setTool,
    restoreCamera(view: DesignViewport) {
      hovered = undefined;
      state.camera = view;
      settle();
    },
    theme() { overview = undefined; palette = colors(); requestPaint(); },
    refresh() { generation++; settle(); },
    dispose() {
      state.resize = undefined;
      wheel.dispose();
      events.abort();
      observer.disconnect();
      if (animation !== undefined) cancelAnimationFrame(animation);
      clearTimeout(rest);
      pictures.dispose();
      canvas.style.objectPosition = "";
      canvas.width = canvas.height = 0;
    },
  };
}
