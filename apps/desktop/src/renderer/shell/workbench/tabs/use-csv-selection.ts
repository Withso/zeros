import { useCallback, useEffect, useRef, useState, type ClipboardEvent, type KeyboardEvent, type PointerEvent, type RefObject } from "react";
import { copiedCells, type CsvPoint, type CsvTable } from "./csv-table";

export const CSV_CELL = "[data-csv-row]";

interface Pins {
  rows: readonly number[];
  columns: readonly number[];
}
const NONE: Pins = { rows: [], columns: [] };

const cellPoint = (cell: Element, at: number): CsvPoint => {
  const { csvRow, csvColumn } = (cell as HTMLElement).dataset;
  return { row: Number(csvRow), column: Number(csvColumn), at };
};

/** The browser selects the table's text; this knows which cells that is, also where they aren't drawn. The cells it
 * starts and ends in are `pins`: they stay drawn, or scrolling them away would end it.
 * While `dragging` from a row, the header and the row numbers must let the pointer through to the cells: touching the
 * header, the table's first row, would select every row above.
 * `start` and `end` stand before the header and behind the last row, for all of the table. */
export function useCsvSelection(
  view: HTMLElement | null,
  table: CsvTable,
  active: boolean,
  start: RefObject<HTMLElement>,
  end: RefObject<HTMLElement>,
) {
  const [pins, setPins] = useState(NONE);
  const [dragging, setDragging] = useState(false);
  const last = useRef<{ range: StaticRange; table: CsvTable; from: CsvPoint; to: CsvPoint } | null>(null);

  const read = useCallback(() => {
    const selection = view && document.getSelection();
    const range = selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null;
    if (!view || !range || !view.contains(range.startContainer) || !view.contains(range.endContainer)) {
      last.current = null;
      setPins(NONE);
      return;
    }
    const known = last.current;
    if (known?.table === table && known.range.startContainer === range.startContainer && known.range.startOffset === range.startOffset &&
      known.range.endContainer === range.endContainer && known.range.endOffset === range.endOffset) return;

    const pointAt = (node: Node, offset: number, stop: boolean): CsvPoint | null => {
      const cell = (node instanceof Element ? node : node.parentElement)?.closest(CSV_CELL);
      if (cell) return cellPoint(cell, node.nodeType === Node.TEXT_NODE || offset === 0 ? offset : Infinity);
      if (start.current?.contains(node)) return { row: 0, column: 0, at: 0 };
      if (end.current?.contains(node)) return { row: table.rows - 1, column: table.columns - 1, at: Infinity };
      const inside = [...view.querySelectorAll(CSV_CELL)].filter((other) => range.intersectsNode(other));
      const nearest = inside.at(stop ? -1 : 0);
      return nearest ? cellPoint(nearest, stop ? Infinity : 0) : null;
    };
    const from = pointAt(range.startContainer, range.startOffset, false);
    const to = pointAt(range.endContainer, range.endOffset, true);
    const { startContainer, startOffset, endContainer, endOffset, collapsed } = range;
    last.current = from && to ? { range: { startContainer, startOffset, endContainer, endOffset, collapsed }, table, from, to } : null;
    const next = [range.startContainer, range.endContainer]
      .map((node) => (node instanceof Element ? node : node.parentElement)?.closest(CSV_CELL))
      .flatMap((cell) => (cell ? [cellPoint(cell, 0)] : []));
    setPins((current) => {
      const rows = next.map((point) => point.row), columns = next.map((point) => point.column);
      return String([current.rows, current.columns]) === String([rows, columns]) ? current : { rows, columns };
    });
  }, [view, table, start, end]);

  useEffect(() => {
    if (!active) return;
    read();
    document.addEventListener("selectionchange", read);
    return () => document.removeEventListener("selectionchange", read);
  }, [active, read]);

  useEffect(() => {
    if (!dragging || !view) return;
    let pointer: { x: number; y: number } | null = null;
    const move = (event: globalThis.PointerEvent) => {
      pointer = { x: event.clientX, y: event.clientY };
    };
    // Above and below the table the browser scrolls it, but selects no further.
    const follow = () => {
      const box = view.getBoundingClientRect();
      if (!pointer || (pointer.y >= box.top && pointer.y < box.bottom)) return;
      const caret = document.caretPositionFromPoint(
        Math.min(Math.max(pointer.x, box.left + 1), box.left + view.clientWidth - 1),
        pointer.y < box.top ? box.top + 1 : box.top + view.clientHeight - 1,
      );
      if (caret && view.contains(caret.offsetNode)) document.getSelection()?.extend(caret.offsetNode, caret.offset);
    };
    const stop = () => setDragging(false);
    window.addEventListener("pointermove", move);
    view.addEventListener("scroll", follow, { passive: true });
    window.addEventListener("pointerup", stop);
    window.addEventListener("pointercancel", stop);
    return () => {
      window.removeEventListener("pointermove", move);
      view.removeEventListener("scroll", follow);
      window.removeEventListener("pointerup", stop);
      window.removeEventListener("pointercancel", stop);
    };
  }, [dragging, view]);

  const onPointerDown = (event: PointerEvent) => {
    if (event.button === 0 && event.target instanceof Element && event.target.closest("[role=rowgroup]")) setDragging(true);
  };
  const onCopy = (event: ClipboardEvent) => {
    read();
    const text = last.current ? copiedCells(table, last.current.from, last.current.to) : "";
    if (!text) {
      // A double click beside a cell's text selects up to the next cell, but no text: the browser would copy that nothing.
      if (last.current) document.getSelection()?.collapseToStart();
      return;
    }
    event.preventDefault();
    event.clipboardData.setData("text/plain", text);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key.toLowerCase() !== "a" || !(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey) return;
    if (!start.current || !end.current) return;
    event.preventDefault();
    document.getSelection()?.setBaseAndExtent(start.current, 0, end.current, 0);
  };
  return { pins, dragging, onPointerDown, onCopy, onKeyDown };
}
