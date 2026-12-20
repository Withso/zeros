import { useLayoutEffect, useRef, type PointerEvent } from "react";

import { useResizeHint } from "../../shell/use-resize-hint";
import {
  COMPOSER_EDITOR_MAX_HEIGHT_VAR,
  COMPOSER_EDITOR_MIN_HEIGHT_VAR,
  clampComposerEditorMaxHeight,
  getComposerEditorMaxHeight,
  setComposerEditorMaxHeight,
  subscribeComposerEditorMaxHeight,
} from "./composer-editor/composer-editor-height";

// Past this much vertical travel the gesture is a drag, not a click.
const DRAG_THRESHOLD_PX = 3;

/** The surface the composer sits in; half its height caps the editor. */
function paneHeight(card: HTMLElement): number {
  const pane = card.closest<HTMLElement>("[data-composer-pane]");
  return pane?.clientHeight ?? window.innerHeight;
}

function setHeightVars(card: HTMLElement, height: string): void {
  if (height) {
    card.style.setProperty(COMPOSER_EDITOR_MAX_HEIGHT_VAR, height);
    card.style.setProperty(COMPOSER_EDITOR_MIN_HEIGHT_VAR, height);
  } else {
    card.style.removeProperty(COMPOSER_EDITOR_MAX_HEIGHT_VAR);
    card.style.removeProperty(COMPOSER_EDITOR_MIN_HEIGHT_VAR);
  }
}

/** A dragged height is both the editor's floor and its cap, so it stays where
 *  it was dropped; without one the editor fits its text up to 200px. */
function applyStoredHeight(card: HTMLElement): void {
  const stored = getComposerEditorMaxHeight();
  setHeightVars(card, stored == null ? "" : `${clampComposerEditorMaxHeight(stored, paneHeight(card))}px`);
}

/**
 * The composer card's top edge: drag to set the editor's height, double-click
 * to reset. Pointer only; a longer draft scrolls inside it.
 * Only an enabled (visible, active) composer follows pane resizes.
 * Render it as a direct child of the card. Its own element finds the card,
 * because a child's layout effect runs before the parent's ref is attached.
 */
export function ComposerResizeEdge({ enabled }: { enabled: boolean }) {
  const edgeRef = useRef<HTMLDivElement | null>(null);
  const cardOf = () => edgeRef.current?.parentElement ?? null;
  useLayoutEffect(() => {
    const card = edgeRef.current?.parentElement;
    if (!enabled || !card) return;
    const apply = () => applyStoredHeight(card);
    apply();
    const unsubscribe = subscribeComposerEditorMaxHeight(apply);
    const pane = card.closest<HTMLElement>("[data-composer-pane]");
    const observer = pane && typeof ResizeObserver !== "undefined" ? new ResizeObserver(apply) : null;
    if (pane) observer?.observe(pane);
    window.addEventListener("resize", apply);
    return () => {
      unsubscribe();
      observer?.disconnect();
      window.removeEventListener("resize", apply);
    };
  }, [enabled]);

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    const card = cardOf();
    const editor = card?.querySelector<HTMLElement>(".composer-pm");
    if (!card || !editor || !event.isPrimary || event.button !== 0) return;
    event.preventDefault();
    const handle = event.currentTarget;
    const pointerId = event.pointerId;
    try {
      handle.setPointerCapture(pointerId);
    } catch {
      /* capture occasionally fails; the window listeners still end the drag */
    }
    const pane = paneHeight(card);
    const startHeight = editor.getBoundingClientRect().height;
    const startY = event.clientY;
    const startVar = card.style.getPropertyValue(COMPOSER_EDITOR_MAX_HEIGHT_VAR);
    const startMinVar = card.style.getPropertyValue(COMPOSER_EDITOR_MIN_HEIGHT_VAR);
    let lastY = startY;
    let height = clampComposerEditorMaxHeight(startHeight, pane);
    let frame: number | null = null;
    let moved = false;
    let finished = false;

    const paint = () => {
      frame = null;
      height = clampComposerEditorMaxHeight(startHeight + startY - lastY, pane);
      setHeightVars(card, `${height}px`);
    };
    const onMove = (move: globalThis.PointerEvent) => {
      if (finished) return;
      lastY = move.clientY;
      if (!moved && Math.abs(lastY - startY) <= DRAG_THRESHOLD_PX) return;
      moved = true;
      frame ??= requestAnimationFrame(paint);
    };
    const finish = () => {
      if (finished) return;
      finished = true;
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
      window.removeEventListener("blur", finish);
      if (frame !== null) {
        cancelAnimationFrame(frame);
        paint();
      }
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      try {
        if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId);
      } catch {
        /* already released */
      }
      if (moved) {
        // Every drag keeps its height, the 200px floor included; only a
        // double-click goes back to fitting the text.
        setComposerEditorMaxHeight(height);
        applyStoredHeight(card);
      } else {
        setHeightVars(card, "");
        if (startVar) card.style.setProperty(COMPOSER_EDITOR_MAX_HEIGHT_VAR, startVar);
        if (startMinVar) card.style.setProperty(COMPOSER_EDITOR_MIN_HEIGHT_VAR, startMinVar);
      }
    };

    document.body.style.cursor = "ns-resize";
    document.body.style.userSelect = "none";
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
    window.addEventListener("blur", finish);
  };

  const onDoubleClick = () => {
    setComposerEditorMaxHeight(null);
    const card = cardOf();
    if (card) applyStoredHeight(card);
  };

  const { hintHandlers, hint } = useResizeHint("Drag to resize · Double-click to reset");
  if (!enabled) return null;
  return (
    <>
      {/* Invisible grab strip on the card's top border; the resize cursor and
          the idle hint are the only affordances. */}
      <div
        ref={edgeRef}
        role="separator"
        aria-orientation="horizontal"
        aria-label="Resize message box"
        data-composer-resize-edge=""
        className="absolute inset-x-3 -top-1 h-2 cursor-ns-resize select-none"
        onPointerDown={onPointerDown}
        onMouseDown={(event) => event.preventDefault()}
        onDoubleClick={onDoubleClick}
        {...hintHandlers}
      />
      {hint}
    </>
  );
}
