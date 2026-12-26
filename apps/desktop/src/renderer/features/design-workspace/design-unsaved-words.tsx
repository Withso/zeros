import { useEffect, useLayoutEffect, useState, type RefObject } from "react";
import { ZerosSpinner } from "../../shared/ui/loading/zeros-spinner";
import { Button, Toolbar } from "../../shared/ui/primitives";
import { DESIGN_CANVAS_INVERSE_ZOOM, designCanvasScreenPixels } from "./design-canvas-camera";
import { TriangleAlert } from "./design-icons";

/** Stands under a text field whose words couldn't be saved, for as long as
 * that is so. */
export function DesignUnsavedWords({ field, left, top, turn, saving, onSave }: {
  field: RefObject<HTMLElement | null>;
  /** Where the field stands, before its turn. */
  left: number;
  top: number;
  turn: { rotation: number; pivotX: number; pivotY: number } | null;
  saving: boolean;
  onSave(): void;
}) {
  const [size, setSize] = useState({ width: 0, height: 0 });
  // The field grows with its words.
  useLayoutEffect(() => {
    const element = field.current;
    if (!element) return;
    const measure = () => setSize((size) => size.width === element.offsetWidth && size.height === element.offsetHeight
      ? size : { width: element.offsetWidth, height: element.offsetHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [field]);
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!saving) return;
    const timer = setTimeout(() => setSlow(true), 300);
    return () => {
      clearTimeout(timer);
      setSlow(false);
    };
  }, [saving]);
  // Upright under what the field covers, also when that is turned.
  const angle = ((turn?.rotation ?? 0) * Math.PI) / 180, pivot = { x: turn?.pivotX ?? 0, y: turn?.pivotY ?? 0 };
  const corners = [0, size.width].flatMap((x) => [0, size.height].map((y) => ({
    x: pivot.x + (x - pivot.x) * Math.cos(angle) - (y - pivot.y) * Math.sin(angle),
    y: pivot.y + (x - pivot.x) * Math.sin(angle) + (y - pivot.y) * Math.cos(angle),
  })));
  const across = corners.map(({ x }) => x);
  return (
    <Toolbar
      size="inline"
      aria-label="Unsaved words"
      data-design-controls=""
      data-design-unsaved-words=""
      className="pointer-events-auto absolute z-2 origin-top-left whitespace-nowrap select-none"
      style={{
        left: left + (Math.min(...across) + Math.max(...across)) / 2,
        top: `calc(${top + Math.max(...corners.map(({ y }) => y))}px + ${designCanvasScreenPixels(6)})`,
        transform: `scale(${DESIGN_CANVAS_INVERSE_ZOOM}) translateX(-50%)`,
      }}
      onPointerDown={(event) => event.stopPropagation()}
      onMouseDown={(event) => event.preventDefault()}
      onDoubleClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <span role="status" className="text-red-text inline-flex items-center gap-1 pl-1.5">
        {/* In the button it would make the sign wider. */}
        {slow ? <ZerosSpinner size={14} label="Saving" /> : <TriangleAlert aria-hidden="true" />}
        Not saved
      </span>
      <Button type="button" variant="ghost" size="inline" disabled={saving} aria-busy={saving || undefined} onClick={onSave}>
        Try again
      </Button>
    </Toolbar>
  );
}
