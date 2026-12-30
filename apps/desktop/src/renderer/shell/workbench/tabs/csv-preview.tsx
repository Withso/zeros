import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from "react";

import { TooltipContent, TooltipRoot, TooltipTrigger, useTooltipDelay } from "@/renderer/shared/ui/primitives/tooltip";
import { cn } from "@/renderer/shared/ui/cn";
import { useScrollMemory } from "../../scroll-memory";
import { SEAM_HANDLE_CLS, SeamLine } from "../../seam-line";
import { fitColumns, measureColumn, measureColumns, NARROWEST, type CsvColumn } from "./csv-columns";
import { shownCell, type CsvTable } from "./csv-table";
import { CSV_CELL, useCsvSelection } from "./use-csv-selection";

const ROW_PX = 29;
const MORE_ROWS = 8;
const MORE_COLUMNS = 1;
const NUMBERS_PX = 38;
const WIDEST_FIT = 800;
const HINT_LENGTH = 2_000;

/** What a person sees again when they come back to the file: switching to its text and back, or to another workspace. */
interface Kept {
  names: readonly string[];
  /** Measured before there was a row to measure. */
  empty: boolean;
  columns: readonly CsvColumn[];
  set: ReadonlyMap<number, number>;
  left: number;
}
const kept = new Map<string, Kept>();
const MOST_KEPT = 64;

function keep(key: string, next: Partial<Kept>): Kept {
  const now = { names: [], empty: true, columns: [], set: new Map(), left: 0, ...kept.get(key), ...next };
  kept.delete(key);
  kept.set(key, now);
  if (kept.size > MOST_KEPT) kept.delete(kept.keys().next().value!);
  return now;
}

type Measure = Parameters<typeof measureColumns>[1];

function measureIn(view: HTMLElement): Measure {
  const context = document.createElement("canvas").getContext("2d");
  if (!context) return (text) => text.length * 7;
  const style = getComputedStyle(view);
  const font = (weight: string) => `${weight} ${style.fontSize} ${style.fontFamily}`;
  const plain = font(style.fontWeight), medium = font(style.getPropertyValue("--weight-medium") || "500");
  return (text, header) => {
    context.font = header ? medium : plain;
    // Numbers stand in digits of one width.
    return context.measureText(text.replace(/\d/g, "0")).width;
  };
}

/** A file that changes keeps the widths of its columns up to the first one with another name. */
function columnsOf(key: string, table: CsvTable, measure: Measure): readonly CsvColumn[] {
  const before = kept.get(key);
  const header = table.row(0);
  // JSON makes a string of its own: a part of the file's text would keep all of it in memory.
  const names = Array.from({ length: table.columns }, (_, index) => JSON.stringify((header[index] ?? "").slice(0, 200)));
  const other = names.findIndex((name, index) => name !== before?.names[index]);
  const same = !before || before.empty ? 0 : other < 0 ? names.length : other;
  const columns = before?.columns.slice(0, same) ?? [];
  if (same < names.length) columns.push(...measureColumns(table, measure).slice(same));
  const set = new Map([...before?.set ?? []].filter(([index]) => index < same));
  return keep(key, { names, empty: table.rows < 2, columns, set }).columns;
}

interface Drawn {
  width: number;
  rows: readonly [first: number, last: number];
  columns: readonly [first: number, last: number];
}

const between = (first: number, last: number, also: readonly number[], count: number) => {
  const indexes = Array.from({ length: Math.max(0, last - first + 1) }, (_, index) => first + index);
  for (const index of also) if (index < count && !(index >= first && index <= last) && !indexes.includes(index)) indexes.push(index);
  return indexes.sort((a, b) => a - b);
};

/** The last column that starts at or before `x`. */
function columnAt(starts: readonly number[], x: number): number {
  let low = 0, high = Math.max(0, starts.length - 2);
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (starts[middle] <= x) low = middle;
    else high = middle - 1;
  }
  return low;
}

/** A CSV or TSV file as a table of plain text: the header stays on top and the row numbers on the left. Only what is in
 * view is drawn. */
export const CsvPreview = memo(function CsvPreview({ table, path, scrollKey, active }: {
  table: CsvTable;
  path: string;
  scrollKey: string;
  active: boolean;
}) {
  const [view, setView] = useState<HTMLDivElement | null>(null);
  useScrollMemory(view, scrollKey);
  const start = useRef<HTMLDivElement>(null);
  const end = useRef<HTMLDivElement>(null);
  const { pins, dragging, onPointerDown, onCopy, onKeyDown } = useCsvSelection(view, table, active, start, end);

  const [lastSet, setLastSet] = useState<ReadonlyMap<number, number>>(new Map());
  const [drawn, setDrawn] = useState<Drawn>({ width: 0, rows: [1, 0], columns: [0, -1] });
  const measure = useMemo(() => view && measureIn(view), [view]);
  const columns = useMemo(() => (measure ? columnsOf(scrollKey, table, measure) : []), [measure, scrollKey, table]);
  const set = kept.get(scrollKey)?.set ?? lastSet;
  const numbers = Math.max(NUMBERS_PX, Math.ceil(measure?.("0".repeat(String(table.rows + table.header).length), false) ?? 0) + 16);

  // A width a person sets moves nothing but its own column; the others fit themselves when the pane changes.
  const chosen = useRef(set);
  chosen.current = set;
  const fitted = useMemo(
    () => fitColumns(columns.map((column) => column.width), drawn.width - numbers, chosen.current),
    [columns, drawn.width, numbers],
  );
  const starts = useMemo(() => {
    const all = [0];
    fitted.forEach((width, index) => all.push(all[index] + (set.get(index) ?? width)));
    return all;
  }, [fitted, set]);
  const resize = useCallback((column: number, width: number) => {
    const next = new Map(kept.get(scrollKey)?.set).set(column, Math.max(NARROWEST, Math.round(width)));
    setLastSet(keep(scrollKey, { set: next }).set);
  }, [scrollKey]);

  const count = table.rows, wide = table.columns;
  const draw = useCallback(() => {
    if (!view?.clientHeight) return;
    const { scrollTop, scrollLeft, clientHeight, clientWidth } = view;
    const next: Drawn = {
      width: clientWidth,
      rows: [Math.max(1, Math.floor(scrollTop / ROW_PX) + 1 - MORE_ROWS), Math.min(count - 1, Math.floor((scrollTop + clientHeight - ROW_PX) / ROW_PX) + 1 + MORE_ROWS)],
      columns: [Math.max(0, columnAt(starts, scrollLeft) - MORE_COLUMNS), Math.min(wide - 1, columnAt(starts, scrollLeft + clientWidth - numbers) + MORE_COLUMNS)],
    };
    setDrawn((current) => (String([current.width, current.rows, current.columns]) === String([next.width, next.rows, next.columns]) ? current : next));
  }, [view, starts, numbers, count, wide]);

  useLayoutEffect(() => {
    if (view) view.scrollLeft = kept.get(scrollKey)?.left ?? 0;
  }, [view, scrollKey]);
  useLayoutEffect(() => {
    if (!view) return;
    draw();
    const onScroll = () => {
      draw();
      if (view.clientHeight) keep(scrollKey, { left: view.scrollLeft });
    };
    const observer = new ResizeObserver(draw);
    observer.observe(view);
    view.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      observer.disconnect();
      view.removeEventListener("scroll", onScroll);
    };
  }, [view, draw, scrollKey]);

  const rows = useMemo(() => between(drawn.rows[0], Math.min(drawn.rows[1], count - 1), pins.rows.filter((row) => row > 0), count), [drawn.rows, pins.rows, count]);
  const shownColumns = useMemo(() => between(drawn.columns[0], Math.min(drawn.columns[1], wide - 1), pins.columns, wide), [drawn.columns, pins.columns, wide]);
  const hint = useCellHint(view, table, active);

  const width = numbers + starts[starts.length - 1];
  return (
    <div className="relative h-full">
      <div
        ref={setView}
        role="table"
        aria-label={`Rows of ${path}`}
        aria-rowcount={count}
        aria-colcount={wide + 1}
        tabIndex={0}
        data-testid="csv-preview"
        data-dragging={dragging || undefined}
        className="group/csv text-fg1 focus-visible:outline-accent h-full overflow-auto text-xs select-text focus-visible:outline-1 focus-visible:-outline-offset-1"
        onCopy={onCopy}
        onKeyDown={onKeyDown}
        onPointerOver={hint.onPointerOver}
        onPointerLeave={hint.clear}
        onPointerDown={(event) => {
          hint.clear();
          onPointerDown(event);
        }}
      >
        <div className="min-w-full" style={{ width }}>
          <div ref={start} />
          <div role="row" aria-rowindex={1} className="bg-bg2 border-border2 sticky top-0 z-2 h-7.25 overflow-x-clip border-b font-medium group-data-dragging/csv:pointer-events-none">
            <RowNumber width={numbers} className="bg-bg2" />
            <Cells table={table} row={0} columns={shownColumns} starts={starts} numbers={numbers} kinds={columns} />
            {shownColumns.map((column) => (
              <ColumnEdge
                key={column}
                left={numbers + starts[column + 1]}
                width={() => starts[column + 1] - starts[column]}
                onResize={(next) => resize(column, next)}
                onFit={() => measure && resize(column, Math.min(WIDEST_FIT, measureColumn(table, column, rows, measure)))}
              />
            ))}
          </div>
          <div role="rowgroup" className="relative" style={{ height: (count - 1) * ROW_PX }}>
            {rows.map((row) => (
              <Row key={row} table={table} row={row} columns={shownColumns} starts={starts} numbers={numbers} kinds={columns} />
            ))}
          </div>
          <div ref={end} />
        </div>
      </div>
      {hint.element}
    </div>
  );
});

interface CellsProps {
  table: CsvTable;
  row: number;
  columns: readonly number[];
  /** Where each column starts, and the last one ends. */
  starts: readonly number[];
  numbers: number;
  kinds: readonly CsvColumn[];
}

const Row = memo(function Row(props: CellsProps) {
  return (
    <div role="row" aria-rowindex={props.row + 1} className="border-border2 absolute h-7.25 w-full border-b" style={{ top: (props.row - 1) * ROW_PX }}>
      <RowNumber width={props.numbers} className="bg-bg1">{props.row + props.table.header}</RowNumber>
      <Cells {...props} />
    </div>
  );
});

function RowNumber({ width, className, children }: { width: number; className: string; children?: number }) {
  return (
    <div
      role={children ? "rowheader" : "cell"}
      aria-colindex={1}
      className={cn("text-fg3 border-border2 sticky left-0 z-1 h-7 border-r px-2 text-right leading-7 tabular-nums select-none group-data-dragging/csv:pointer-events-none", className)}
      style={{ width }}
    >
      {children}
    </div>
  );
}

function Cells({ table, row, columns, starts, numbers, kinds }: CellsProps) {
  const values = table.row(row);
  return columns.map((column) => (
    <div
      key={column}
      role={row ? "cell" : "columnheader"}
      aria-colindex={column + 2}
      data-csv-row={row}
      data-csv-column={column}
      className={cn(
        "border-border2 absolute top-0 h-7 overflow-hidden border-r px-2 leading-7 text-ellipsis whitespace-pre",
        kinds[column]?.number && "text-right tabular-nums",
      )}
      style={{ left: numbers + starts[column], width: starts[column + 1] - starts[column] }}
    >
      {shownCell(values[column] ?? "")}
    </div>
  ));
}

/** The line behind a header: dragged, it sets the column's width; a double click fits it to its text. */
function ColumnEdge({ left, width, onResize, onFit }: {
  left: number;
  width: () => number;
  onResize: (width: number) => void;
  onFit: () => void;
}) {
  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const edge = event.currentTarget, from = event.clientX - width();
    const move = (next: PointerEvent) => onResize(next.clientX - from);
    edge.setPointerCapture(event.pointerId);
    edge.addEventListener("pointermove", move);
    edge.addEventListener("lostpointercapture", () => edge.removeEventListener("pointermove", move), { once: true });
  };
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize column"
      className={cn(SEAM_HANDLE_CLS, "absolute inset-y-0 w-1.75 cursor-col-resize select-none")}
      style={{ left: left - 4 }}
      onPointerDown={onPointerDown}
      onMouseDown={(event) => event.preventDefault()}
      onDoubleClick={onFit}
    >
      <SeamLine orientation="vertical" className="inset-y-0 left-0.75" />
    </div>
  );
}

/** One tooltip for all cells: the whole text of the one the pointer rests on, when it doesn't show. */
function useCellHint(view: HTMLElement | null, table: CsvTable, active: boolean) {
  const delay = useTooltipDelay();
  const [hint, setHint] = useState<{ text: string; style: CSSProperties } | null>(null);
  const waiting = useRef<{ cell: Element; timer: ReturnType<typeof setTimeout> } | null>(null);
  const clear = useCallback(() => {
    clearTimeout(waiting.current?.timer);
    waiting.current = null;
    setHint(null);
  }, []);
  useEffect(() => clear, [clear, table, active]);
  useEffect(() => {
    view?.addEventListener("scroll", clear, { passive: true });
    return () => view?.removeEventListener("scroll", clear);
  }, [view, clear]);

  const show = (cell: HTMLElement) => {
    const outer = view?.getBoundingClientRect();
    const value = table.row(Number(cell.dataset.csvRow))[Number(cell.dataset.csvColumn)] ?? "";
    if (!outer || !cell.isConnected || (cell.scrollWidth <= cell.clientWidth && shownCell(value) === value)) return;
    const box = cell.getBoundingClientRect();
    const left = Math.max(box.left, outer.left), right = Math.min(box.right, outer.right);
    setHint({
      text: value.length > HINT_LENGTH ? `${value.slice(0, HINT_LENGTH)}…` : value,
      style: { left: left - outer.left, top: box.top - outer.top, width: right - left, height: box.height },
    });
  };
  const onPointerOver = (event: ReactPointerEvent) => {
    const cell = event.target instanceof Element ? event.target.closest<HTMLElement>(CSV_CELL) : null;
    if (cell === waiting.current?.cell) return;
    clear();
    if (cell && !event.buttons) waiting.current = { cell, timer: setTimeout(() => show(cell), delay) };
  };
  const element = hint && (
    <TooltipRoot open onOpenChange={(open) => { if (!open) clear(); }}>
      <TooltipTrigger asChild>
        <span aria-hidden className="pointer-events-none absolute" style={hint.style} />
      </TooltipTrigger>
      <TooltipContent className="max-h-(--radix-tooltip-content-available-height) items-start">
        <span className="min-w-0 break-words whitespace-pre-wrap">{hint.text}</span>
      </TooltipContent>
    </TooltipRoot>
  );
  return { onPointerOver, clear, element };
}
