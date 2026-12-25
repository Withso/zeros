import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type MutableRefObject, type PointerEvent as ReactPointerEvent } from "react";

import { cn } from "../../shared/ui/cn";
import { Input } from "../../shared/ui/primitives";
import { DESIGN_CANVAS_CHIP_CLS } from "./design-canvas-chip";
import { designResizeCursor } from "./design-canvas-cursors";
import { designOverlayCounterTransform, designSelectionLocalDelta, type DesignSelectionBox, type DesignSelectionOverlayFrame } from "./design-canvas-math";
import { createDesignGestureLoop } from "./design-gesture-loop";
import {
  DESIGN_RADIUS_CORNERS, designCornerPreviewStyles, designCornersHeld, designCornerStyles, designDrawnRadius,
  designRadiusBase, designRadiusCornerDelta, designRadiusDragValue, designRadiusHandleFits, designSpacingEntryValue, type DesignRadiusCorner,
} from "./design-layout-tools";
import { beginDesignPointerGesture } from "./design-pointer-gesture";
import { releaseDesignNodeStateOn } from "./state/design-held-state";
import { designLayoutToolsKey, useDesignLayoutToolsEmphasis } from "./state/design-layout-tools-live";
import { clearDesignLivePreview, publishDesignGestureLivePreview } from "./state/design-live-preview";
import { clearDesignNodeStylePreviewTransient, previewDesignNodeStylesTransient } from "./state/design-selection";

/** A press that moves less than this is a click, which opens the number. */
const PULL_THRESHOLD = 3;
const LONGEST_ENTRY = 9999;
/** Arrow keys on a point are one change until they rest for this long. */
const STEPS_REST_MS = 500;
/** Below this short side on the screen the points take less room for a press. */
const ROOMY = 160;
/** A row of the card lights them up on a layer that is too small to pull them. */
const ROOM_TO_POINT = 52;
const FALLING = designResizeCursor(45);
const RISING = designResizeCursor(135);

const CORNER_NAMES: Record<DesignRadiusCorner, string> = {
  "top-left": "Top left", "top-right": "Top right", "bottom-right": "Bottom right", "bottom-left": "Bottom left",
};
const COMPUTED = {
  "top-left": "borderTopLeftRadius", "top-right": "borderTopRightRadius",
  "bottom-right": "borderBottomRightRadius", "bottom-left": "borderBottomLeftRadius",
} as const;

interface Held { alt: boolean; shift: boolean; reach: boolean }
const NOTHING_HELD: Held = { alt: false, shift: false, reach: false };
/** Cmd or Ctrl reaches past the points to what lies under them. */
const heldBy = (event: { altKey: boolean; shiftKey: boolean; metaKey: boolean; ctrlKey: boolean }): Held =>
  ({ alt: event.altKey, shift: event.shiftKey, reach: event.metaKey || event.ctrlKey });

/** The selected layer's four corner points. Each has one place inside its own
 * corner, for every radius and while it is pulled; only its color changes. */
export function DesignCornerPoints({ workspaceId, frame, sourceVersion, nodeId, wholeFrame, box, overlay, styles, zoom, active, liveZoom, gestureCancelRef, canPull, onCommit }: {
  workspaceId: string;
  frame: string;
  sourceVersion: string;
  nodeId: string;
  /** The points of a whole frame show with the pointer anywhere on the frame. */
  wholeFrame: boolean;
  box: DesignSelectionBox;
  overlay: DesignSelectionOverlayFrame;
  styles: Record<string, string>;
  zoom: number;
  active: boolean;
  /** The zoom as painted, ahead of `zoom` while the canvas moves. */
  liveZoom(): number;
  gestureCancelRef: MutableRefObject<(() => void) | null>;
  /** False while a press moves the canvas instead. */
  canPull(): boolean;
  onCommit(styles: Record<string, string | null>): Promise<unknown>;
}) {
  const [held, setHeld] = useState(NOTHING_HELD);
  const [over, setOver] = useState<DesignRadiusCorner | null>(null);
  const [pull, setPull] = useState<{ corner: DesignRadiusCorner; corners: readonly DesignRadiusCorner[]; value: number } | null>(null);
  const [entry, setEntry] = useState<{ corner: DesignRadiusCorner; corners: readonly DesignRadiusCorner[]; draft: string; invalid?: boolean } | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const closedRef = useRef<typeof entry>(null);
  /** What the arrow keys reached last, until it is saved. */
  const steppedRef = useRef<Record<DesignRadiusCorner, string> | null>(null);
  /** Arrow keys that show on the canvas and are not saved yet. */
  const stepsRef = useRef<{ timer: number; corner: DesignRadiusCorner; alone: boolean; save(): void } | null>(null);
  const saveSteps = () => {
    const steps = stepsRef.current;
    if (!steps) return;
    stepsRef.current = null;
    window.clearTimeout(steps.timer);
    steps.save();
  };
  const saveStepsRef = useRef(saveSteps);
  saveStepsRef.current = saveSteps;
  useEffect(() => () => saveStepsRef.current(), []);
  const emphasis = useDesignLayoutToolsEmphasis(designLayoutToolsKey(workspaceId, frame, nodeId));

  useEffect(() => {
    if (!active) return;
    const hear = (event: globalThis.KeyboardEvent) => {
      // Undo takes back what the arrows did, so it has to be saved by then.
      if (event.type === "keydown" && !/^(Arrow|Shift|Alt)/.test(event.key)) saveStepsRef.current();
      setHeld((before) => {
        const next = heldBy(event);
        return next.alt === before.alt && next.shift === before.shift && next.reach === before.reach ? before : next;
      });
    };
    const release = () => setHeld(NOTHING_HELD);
    window.addEventListener("keydown", hear, true);
    window.addEventListener("keyup", hear, true);
    window.addEventListener("blur", release);
    return () => {
      window.removeEventListener("keydown", hear, true);
      window.removeEventListener("keyup", hear, true);
      window.removeEventListener("blur", release);
    };
  }, [active]);

  const typing = entry?.corner;
  useEffect(() => {
    if (!typing) return;
    inputRef.current?.focus({ preventScroll: true });
    inputRef.current?.select();
  }, [typing]);

  const current = Object.fromEntries(DESIGN_RADIUS_CORNERS.map((corner) =>
    [corner, styles[COMPUTED[corner]] || "0px"])) as Record<DesignRadiusCorner, string>;
  const radii = Object.fromEntries(DESIGN_RADIUS_CORNERS.map((corner) =>
    [corner, designRadiusBase(current[corner], box.width, box.height)])) as Record<DesignRadiusCorner, number>;
  const pointed = DESIGN_RADIUS_CORNERS.filter((corner) =>
    emphasis?.some((name) => name === "border-radius" || name === `border-${corner}-radius`));

  const screen = Math.min(overlay.width, overlay.height) * zoom;
  const roomFor = designRadiusHandleFits(overlay.width, overlay.height, zoom) || (pointed.length > 0 && screen >= ROOM_TO_POINT);
  if (!roomFor && !pull && !entry) return null;

  const lit = pull?.corners ?? entry?.corners ?? (over ? designCornersHeld(over, held) : pointed);
  const counter = designOverlayCounterTransform(overlay);
  const limit = Math.floor(Math.min(box.width, box.height) / 2);

  const press = (event: ReactPointerEvent<HTMLSpanElement>, corner: DesignRadiusCorner) => {
    if (!event.isPrimary || event.button !== 0 || event.metaKey || event.ctrlKey || !canPull()) return;
    event.preventDefault();
    event.stopPropagation();
    gestureCancelRef.current?.();
    saveSteps();
    setEntry(null);
    const base = designDrawnRadius(corner, radii, box.width, box.height), from = { x: event.clientX, y: event.clientY };
    const node = { workspaceId, frame, sourceVersion, nodeId };
    const loop = createDesignGestureLoop({ request: (next) => previewDesignNodeStylesTransient({ ...node, styles: next }) });
    let at = from, keys = heldBy(event), pulling = false, corners = designCornersHeld(corner, keys), value = base;
    const run = () => {
      if (!pulling && Math.hypot(at.x - from.x, at.y - from.y) < PULL_THRESHOLD) {
        corners = designCornersHeld(corner, keys);
        setPull({ corner, corners, value: radii[corner] });
        return;
      }
      const scale = liveZoom();
      const local = designSelectionLocalDelta({ x: (at.x - from.x) / scale, y: (at.y - from.y) / scale }, box);
      const nextValue = designRadiusDragValue(base, designRadiusCornerDelta(corner, local), box.width, box.height);
      const nextCorners = designCornersHeld(corner, keys);
      if (pulling && nextValue === value && nextCorners.length === corners.length && nextCorners.every((name) => corners.includes(name))) return;
      if (!pulling) releaseDesignNodeStateOn(workspaceId, frame, nodeId);
      pulling = true;
      value = nextValue;
      corners = nextCorners;
      setPull({ corner, corners, value });
      const preview = designCornerPreviewStyles(corners, value, current);
      publishDesignGestureLivePreview(workspaceId, frame, nodeId, preview);
      loop.author(preview);
    };
    // A key changes the corners while the hand stands still, too.
    const key = (next: globalThis.KeyboardEvent) => { keys = heldBy(next); run(); };
    window.addEventListener("keydown", key, true);
    window.addEventListener("keyup", key, true);
    const end = () => {
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("keyup", key, true);
      gestureCancelRef.current = null;
      setPull(null);
    };
    const restore = () => {
      clearDesignLivePreview(workspaceId, frame, nodeId);
      void clearDesignNodeStylePreviewTransient(node).catch(() => {});
    };
    setPull({ corner, corners, value: radii[corner] });
    gestureCancelRef.current = beginDesignPointerGesture({
      target: event.currentTarget, pointerId: event.pointerId,
      cursor: corner === "top-left" || corner === "bottom-right" ? FALLING : RISING,
      onMove: (next) => { at = { x: next.clientX, y: next.clientY }; keys = heldBy(next); run(); },
      onFinish: () => {
        end();
        if (!pulling) { loop.stop(); setEntry({ corner, corners, draft: String(radii[corner]) }); return; }
        if (value === base) { loop.stop(); restore(); return; }
        loop.finish();
        void onCommit(designCornerStyles(corners, value, current));
      },
      onCancel: () => { loop.stop(); end(); if (pulling) restore(); },
    });
  };

  const step = (event: KeyboardEvent<HTMLSpanElement>, corner: DesignRadiusCorner) => {
    if (event.target !== event.currentTarget) return;
    if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      setEntry({ corner, corners: event.altKey ? [corner] : DESIGN_RADIUS_CORNERS, draft: String(radii[corner]) });
      return;
    }
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    const alone = event.altKey, steps = stepsRef.current;
    if (steps && (steps.corner !== corner || steps.alone !== alone)) saveSteps();
    const from = steppedRef.current ?? current;
    const before = designRadiusBase(from[corner], box.width, box.height);
    const by = (event.shiftKey ? 10 : 1) * (["ArrowLeft", "ArrowDown"].includes(event.key) ? -1 : 1);
    const value = designRadiusDragValue(before, { x: by, y: by }, box.width, box.height);
    if (value === before) return;
    const corners = designCornersHeld(corner, { alt: alone, shift: false }), preview = designCornerPreviewStyles(corners, value, from);
    const reached = Object.fromEntries(DESIGN_RADIUS_CORNERS.map((name) => [name, preview[`border-${name}-radius`]])) as Record<DesignRadiusCorner, string>;
    steppedRef.current = reached;
    releaseDesignNodeStateOn(workspaceId, frame, nodeId);
    publishDesignGestureLivePreview(workspaceId, frame, nodeId, preview);
    void previewDesignNodeStylesTransient({ workspaceId, frame, sourceVersion, nodeId, styles: preview }).catch(() => {});
    window.clearTimeout(stepsRef.current?.timer);
    stepsRef.current = { timer: window.setTimeout(() => saveStepsRef.current(), STEPS_REST_MS), corner, alone,
      save: () => void onCommit(designCornerStyles(corners, value, from)).finally(() => {
        if (steppedRef.current === reached) steppedRef.current = null;
      }) };
  };

  const closeEntry = (save: boolean, back?: HTMLElement) => {
    // Handing the keyboard back blurs the field, which asks again.
    if (!entry || closedRef.current === entry) return;
    const value = save ? designSpacingEntryValue(entry.draft) : null;
    if (save && value === null) { setEntry({ ...entry, invalid: true }); return; }
    closedRef.current = entry;
    setEntry(null);
    back?.closest<HTMLElement>("[data-design-canvas-viewport]")?.focus({ preventScroll: true });
    if (value === null) return;
    const next = Math.min(LONGEST_ENTRY, value);
    if (entry.corners.some((corner) => current[corner] !== `${next}px`)) void onCommit(designCornerStyles(entry.corners, next, current));
  };

  return (
    <span
      data-design-corner-points={wholeFrame ? "frame" : "layer"}
      data-held={pull || entry || over ? "" : undefined}
      data-pointed={pointed.length ? "" : undefined}
      data-busy={pull || entry ? "" : undefined}
      data-reach={held.reach && !pull && !entry ? "" : undefined}
      data-tight={screen < ROOMY ? "" : undefined}
      className="zd-design-corner-points pointer-events-none absolute inset-0"
    >
      {DESIGN_RADIUS_CORNERS.map((corner) => {
        const value = pull?.corners.includes(corner) ? pull.value : radii[corner];
        const [row, side] = corner.split("-") as ["top" | "bottom", "left" | "right"];
        const chip = { transform: `translate(-50%, 0) ${counter}` } as CSSProperties;
        return (
          <span
            key={corner}
            role="slider"
            tabIndex={0}
            aria-label={`${CORNER_NAMES[corner]} corner radius`}
            aria-valuenow={value}
            aria-valuemin={0}
            aria-valuemax={Math.max(value, limit)}
            data-design-controls=""
            data-design-radius-handle={corner}
            data-lit={lit.includes(corner) ? "" : undefined}
            data-pulled={pull?.corners.includes(corner) ? "" : undefined}
            className="zd-design-corner-point"
            style={{ [row]: 0, [side]: 0, transformOrigin: `${row} ${side}` }}
            onPointerEnter={(event) => { setHeld(heldBy(event)); setOver(corner); }}
            onPointerLeave={() => setOver((before) => (before === corner ? null : before))}
            onPointerDown={(event) => press(event, corner)}
            onDoubleClick={(event) => event.stopPropagation()}
            onKeyDown={(event) => step(event, corner)}
            onBlur={saveSteps}
          >
            {entry?.corner === corner ? (
              <Input
                ref={inputRef}
                size="inline"
                data-design-corner-input=""
                className="zd-design-inline-spacing-input zd-design-corner-value text-2xxs w-11 px-1 tabular-nums"
                style={chip}
                inputMode="decimal"
                aria-label={entry.corners.length === 4 ? "Corner radius" : `${CORNER_NAMES[corner]} corner radius`}
                aria-invalid={entry.invalid ? true : undefined}
                value={entry.draft}
                onPointerDown={(event) => event.stopPropagation()}
                onChange={(event) => setEntry({ ...entry, draft: event.target.value, invalid: false })}
                onKeyDown={(event) => {
                  event.stopPropagation();
                  if (event.key !== "Enter" && event.key !== "Escape") return;
                  event.preventDefault();
                  closeEntry(event.key === "Enter", event.currentTarget);
                }}
                onBlur={() => closeEntry(true)}
              />
            ) : pull?.corner === corner || (over === corner && !pull && !entry) ? (
              <span aria-hidden className={cn(DESIGN_CANVAS_CHIP_CLS, "zd-design-corner-value")} style={chip}>{value}</span>
            ) : null}
          </span>
        );
      })}
    </span>
  );
}
