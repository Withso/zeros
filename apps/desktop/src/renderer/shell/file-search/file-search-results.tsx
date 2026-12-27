import { useCallback, useLayoutEffect, useRef, type ReactNode } from "react";
import { defaultRangeExtractor, useVirtualizer } from "@tanstack/react-virtual";
import { ChevronDown, ChevronRight, CircleAlert } from "lucide-react";

import { FileTypeIcon } from "../../features/agent/composer-editor/file-type-icon";
import { REPOSITORY_ICON_CHIP_CLS, RepositoryIconGraphic } from "../../features/repositories/repository-icon";
import { cn } from "../../shared/ui/cn";
import { TruncateStart } from "../../shared/ui/primitives/truncate-start";
import { canSelect, countLabel, fileMatches, shownLine, type FileSearchRow, type ListRow, type RepositoryRow } from "./file-search-model";

const NAME_HEIGHT = 28;
const LINE_HEIGHT = 26;
/** Above a file and above a repository, but not at the top or right below its repository's name. */
const FILE_GAP = 6;
const REPOSITORY_GAP = 10;
const gapAbove = (rows: readonly ListRow[], index: number) => {
  const { kind } = rows[index]!;
  if (!index || kind === "line" || rows[index - 1]!.kind === "repository") return 0;
  return kind === "file" ? FILE_GAP : REPOSITORY_GAP;
};
const rowHeight = (rows: readonly ListRow[], index: number) =>
  rows[index]!.kind === "line" ? LINE_HEIGHT : NAME_HEIGHT + gapAbove(rows, index);

const NO_ICON = { imageUrl: null, source: null };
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

function RepositoryName({ row: { folder, files, failed } }: { row: RepositoryRow }) {
  return (
    <>
      <RepositoryIconGraphic choice={null} automatic={NO_ICON} name={folder} className={REPOSITORY_ICON_CHIP_CLS} />
      <span className="text-fg1 min-w-0 truncate text-xs">{folder}</span>
      {failed && <CircleAlert aria-hidden="true" className="text-red-text -mr-1 size-3.5 shrink-0" />}
      <span className={cn("text-3xxs shrink-0 tabular-nums", failed ? "text-red-text" : "text-fg3")}>
        {[failed && "The search stopped early.", files.length > 0 && countLabel(files)].filter(Boolean).join(" ")}
      </span>
    </>
  );
}

interface FileSearchResultsProps {
  id: string;
  rows: readonly ListRow[];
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
    estimateSize: (index) => rowHeight(rows, index),
    getItemKey: useCallback((index: number) => rows[index]!.id, [rows]),
    // Opens where it was left, with the selected row in view.
    initialOffset: () => Math.max(0, rows.slice(0, Math.max(0, selected)).reduce((top, _, index) => top + rowHeight(rows, index), 0) - 160),
    overscan: 8,
    // The field names the selected row, so it is there also while it is scrolled away.
    rangeExtractor: (range) => [...new Set([...defaultRangeExtractor(range), ...(rows[selected] ? [selected] : [])])],
  });
  const selectedId = rows[selected]?.id, several = rows[0]?.kind === "repository";

  useLayoutEffect(() => {
    const view = scroller.current, row = list.measurementsCache[selected], byPointer = pointed.current;
    pointed.current = false;
    // A row that moves away from under the pointer is another one by the time of the click.
    if (!view || !row || !selectedId || byPointer) return;
    // The first line comes into view with the names above it.
    let first = selected;
    while (first > 0 && !canSelect(rows[first - 1])) first -= 1;
    const top = list.measurementsCache[first]!.start;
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
          const row = rows[index]!, on = index === selected;
          const place = { transform: `translateY(${start}px)`, paddingTop: gapAbove(rows, index) };
          if (row.kind === "repository") {
            return (
              <div key={row.id} role="presentation" className="absolute inset-x-0 top-0" style={place}>
                <div id={`${id}-${index}`} role="treeitem" aria-level={1} aria-expanded data-row={row.id} className={cn(ROW, "h-7")}>
                  <RepositoryName row={row} />
                </div>
              </div>
            );
          }
          const isFile = row.kind === "file", { path } = row.file, slash = path.lastIndexOf("/");
          const Chevron = isFile && row.folded ? ChevronRight : ChevronDown;
          return (
            <div key={row.id} role="presentation" className="absolute inset-x-0 top-0" style={place}>
              <div
                id={`${id}-${index}`}
                role="treeitem"
                aria-level={(isFile ? 1 : 2) + (several ? 1 : 0)}
                aria-posinset={row.position}
                aria-setsize={isFile ? undefined : row.file.hits.length}
                aria-expanded={isFile ? !row.folded : undefined}
                aria-selected={on}
                data-row={row.id}
                className={cn(ROW, isFile ? "h-7 hover:bg-fg1/8" : "h-6.5", on && "bg-fg1/8")}
                onPointerMove={(event) => {
                  // A list that scrolls under a pointer at rest selects nothing.
                  const rest = pointer.current?.x === event.clientX && pointer.current.y === event.clientY;
                  pointer.current = { x: event.clientX, y: event.clientY };
                  if (rest || on || (isFile && !row.folded)) return;
                  pointed.current = true;
                  onSelect(index);
                }}
                onClick={() => (isFile ? onToggle(row) : onOpen(row))}
              >
                {isFile ? (
                  <>
                    <Chevron aria-hidden="true" className="text-fg3 size-3 shrink-0" />
                    <FileTypeIcon name={path} size={16} />
                    <span className="text-fg1 max-w-[60%] shrink-0 truncate text-xs">{path.slice(slash + 1)}</span>
                    <TruncateStart className={cn("flex-1 text-xs @max-[520px]/results:invisible", on ? "text-fg2" : "text-fg3")}>
                      {path.slice(row.repository ? row.repository.length + 1 : 0, Math.max(0, slash))}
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
