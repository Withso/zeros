import { useCallback, useLayoutEffect, useRef, type ReactNode } from "react";
import { defaultRangeExtractor, useVirtualizer } from "@tanstack/react-virtual";
import { ChevronDown, ChevronRight } from "lucide-react";

import { FileTypeIcon } from "../../features/agent/composer-editor/file-type-icon";
import { cn } from "../../shared/ui/cn";
import { TruncateStart } from "../../shared/ui/primitives/truncate-start";
import { fileMatches, shownLine, type FileSearchRow } from "./file-search-model";

const FILE_HEIGHT = 28;
const LINE_HEIGHT = 26;
const FILE_GAP = 6;
const rowHeight = (row: FileSearchRow, index: number) =>
  row.kind === "line" ? LINE_HEIGHT : FILE_HEIGHT + (index ? FILE_GAP : 0);

const ROW = "flex items-center gap-2 rounded-md pr-3 pl-2.5";

function LineText({ row, selected }: { row: FileSearchRow & { kind: "line" }; selected: boolean }) {
  const { text, ranges } = shownLine(row.hit);
  const parts: ReactNode[] = [];
  let at = 0;
  for (const [from, to] of ranges) {
    parts.push(text.slice(at, from), (
      <mark key={from} className={cn("text-fg1", selected ? "bg-(--yellow-wash)/54" : "bg-(--yellow-wash)/35")}>{text.slice(from, to)}</mark>
    ));
    at = to;
  }
  return <>{parts}{text.slice(at)}</>;
}

interface FileSearchResultsProps {
  id: string;
  rows: readonly FileSearchRow[];
  selected: number;
  /** A pattern is unfinished: these are from before. */
  dimmed: boolean;
  /** Below the last row. */
  end?: string;
  onSelect: (index: number) => void;
  onOpen: (row: FileSearchRow) => void;
  onToggle: (row: FileSearchRow) => void;
}

/** Every file with its lines. Only the rows on screen are drawn, and the keyboard stays in the field above. */
export function FileSearchResults({ id, rows, selected, dimmed, end, onSelect, onOpen, onToggle }: FileSearchResultsProps) {
  const scroller = useRef<HTMLDivElement>(null);
  const pointer = useRef<{ x: number; y: number } | null>(null);
  const pointed = useRef(false);
  const list = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scroller.current,
    estimateSize: (index) => rowHeight(rows[index]!, index),
    getItemKey: useCallback((index: number) => rows[index]!.id, [rows]),
    // Opens where it was left, with the selected row in view.
    initialOffset: () => Math.max(0, rows.slice(0, Math.max(0, selected)).reduce((top, row, index) => top + rowHeight(row, index), 0) - 160),
    overscan: 8,
    // The field names the selected row, so it is there also while it is scrolled away.
    rangeExtractor: (range) => [...new Set([...defaultRangeExtractor(range), ...(rows[selected] ? [selected] : [])])],
  });
  const selectedId = rows[selected]?.id;

  useLayoutEffect(() => {
    const view = scroller.current, row = list.measurementsCache[selected], byPointer = pointed.current;
    pointed.current = false;
    // A row that moves away from under the pointer is another one by the time of the click.
    if (!view || !row || !selectedId || byPointer) return;
    // The first line of a file comes into view with the file's name.
    const top = rows[selected - 1]?.kind === "file" ? list.measurementsCache[selected - 1]!.start : row.start;
    if (top < view.scrollTop) view.scrollTop = top;
    else if (row.end > view.scrollTop + view.clientHeight) view.scrollTop = row.end - view.clientHeight;
    // Only when another row is selected: a list that grows below stays where the person scrolled it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId]);

  return (
    <div
      id={id}
      ref={scroller}
      role="tree"
      aria-label="Search results"
      className={cn("@container/results min-h-0 flex-1 overflow-y-auto overscroll-contain px-1 pb-1", dimmed && "pointer-events-none opacity-50")}
    >
      <div role="presentation" className="relative" style={{ height: list.getTotalSize() }}>
        {list.getVirtualItems().map(({ index, start }) => {
          const row = rows[index]!;
          const on = index === selected, slash = row.file.path.lastIndexOf("/");
          const Chevron = row.kind === "file" && row.folded ? ChevronRight : ChevronDown;
          return (
            <div key={row.id} role="presentation" className={cn("absolute inset-x-0 top-0", row.kind === "file" && index > 0 && "pt-1.5")}
              style={{ transform: `translateY(${start}px)` }}>
              <div
                id={`${id}-${index}`}
                role="treeitem"
                aria-level={row.kind === "file" ? 1 : 2}
                aria-posinset={row.position}
                aria-setsize={row.kind === "file" ? undefined : row.file.hits.length}
                aria-expanded={row.kind === "file" ? !row.folded : undefined}
                aria-selected={on}
                data-row={row.id}
                className={cn(ROW, row.kind === "file" ? "h-7 hover:bg-fg1/8" : "h-6.5", on && "bg-fg1/8")}
                onPointerMove={(event) => {
                  // A list that scrolls under a pointer at rest selects nothing.
                  const rest = pointer.current?.x === event.clientX && pointer.current.y === event.clientY;
                  pointer.current = { x: event.clientX, y: event.clientY };
                  if (rest || on || (row.kind === "file" && !row.folded)) return;
                  pointed.current = true;
                  onSelect(index);
                }}
                onClick={() => (row.kind === "line" ? onOpen(row) : onToggle(row))}
              >
                {row.kind === "file" ? (
                  <>
                    <Chevron aria-hidden="true" className="text-fg3 size-3 shrink-0" />
                    <FileTypeIcon name={row.file.path} size={16} />
                    <span className="text-fg1 max-w-[60%] shrink-0 truncate text-xs">{row.file.path.slice(slash + 1)}</span>
                    <TruncateStart className={cn("flex-1 text-xs @max-[520px]/results:invisible", on ? "text-fg2" : "text-fg3")}>
                      {slash > 0 ? row.file.path.slice(0, slash) : ""}
                    </TruncateStart>
                    <span className={cn("text-3xxs tabular-nums", on ? "text-fg2" : "text-fg3")}>{fileMatches(row.file).toLocaleString("en-US")}</span>
                  </>
                ) : (
                  <>
                    <span className={cn("text-3xxs w-9 shrink-0 text-right font-mono tabular-nums", on ? "text-fg2" : "text-fg3")}>{row.hit.line}</span>
                    <span className={cn("text-3xxs min-w-0 flex-1 truncate font-mono whitespace-pre", on ? "text-fg1" : "text-fg2")}>
                      <LineText row={row} selected={on} />
                    </span>
                  </>
                )}
              </div>
            </div>
          );
        })}
      </div>
      {end && <p className="text-fg2 px-4 py-3 text-center text-xs">{end}</p>}
    </div>
  );
}
