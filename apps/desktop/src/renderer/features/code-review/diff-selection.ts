import { cleanLastNewline, type FileDiffMetadata } from "@pierre/diffs";

export type DiffSide = "additions" | "deletions";
export type DiffLayout = "unified" | "split";

/** One end of a selection, by file, side, line and letter: it outlives the
 *  drawn row it was made on. */
export interface DiffPoint {
  id: string;
  side: DiffSide;
  line: number;
  character: number;
}

/** Which of the drawn rows a selection takes: all of them in one column, one
 *  side of two, or the removed lines alone. */
export type DiffColumn = "all" | "removed" | DiffSide;

interface DiffEnd {
  id: string;
  row: number;
  character: number;
}

/** A selection in reading order. */
export interface DiffRange {
  column: DiffColumn;
  start: DiffEnd;
  end: DiffEnd;
  backward: boolean;
}

/** Unfolded lines around each hunk, as the viewer keeps them. */
export type UnfoldedLines = ReadonlyMap<number, { fromStart: number; fromEnd: number }> | true | undefined;

/** The viewer draws a fold this short as its lines. */
const SHORTEST_FOLD = 2;

/** Every row a file's card draws, on screen or not, without the folded ones. */
export class DiffRows {
  // Per row, each side's 1-based line (0 without one) and its text's index.
  private readonly lines: Record<DiffSide, number[]> = { additions: [], deletions: [] };
  private readonly texts: Record<DiffSide, number[]> = { additions: [], deletions: [] };
  private readonly unchanged: boolean[] = [];
  private readonly rows: Record<DiffSide, Map<number, number>> = { additions: new Map(), deletions: new Map() };

  private constructor(private readonly source: Record<DiffSide, readonly string[]>) {}

  static ofFile(contents: string): DiffRows {
    const rows = new DiffRows({ additions: contents ? contents.split(/(?<=\n)/) : [], deletions: [] });
    for (let index = 0; index < rows.source.additions.length; index++) rows.push(0, 0, index + 1, index, true);
    return rows;
  }

  static ofDiff(diff: FileDiffMetadata, layout: DiffLayout, unfolded?: UnfoldedLines): DiffRows {
    const rows = new DiffRows({ additions: diff.additionLines, deletions: diff.deletionLines });
    const unfold = (region: number, size: number) => {
      // Only a diff with the whole file behind it can draw its folds.
      if (diff.isPartial || size <= 0) return { fromStart: 0, fromEnd: 0 };
      const open = unfolded === true || size < SHORTEST_FOLD ? undefined : unfolded?.get(region) ?? { fromStart: 0, fromEnd: 0 };
      return !open || open.fromStart + open.fromEnd >= size ? { fromStart: size, fromEnd: 0 } : open;
    };
    // The 0-based lines before the next row, on each side.
    let oldLine = 0;
    let newLine = 0;
    const context = (count: number, oldIndex = oldLine, newIndex = newLine) => {
      for (let index = 0; index < count; index++)
        rows.push(++oldLine, oldIndex + index, ++newLine, newIndex + index, true);
    };
    diff.hunks.forEach((hunk, hunkIndex) => {
      // A side without lines names the line before the hunk, not its first.
      const oldStart = hunk.deletionStart - (hunk.deletionCount ? 1 : 0);
      const newStart = hunk.additionStart - (hunk.additionCount ? 1 : 0);
      const fold = Math.max(hunk.collapsedBefore, 0);
      const { fromStart, fromEnd } = unfold(hunkIndex, fold);
      oldLine = oldStart - fold;
      newLine = newStart - fold;
      context(fromStart);
      oldLine = oldStart - fromEnd;
      newLine = newStart - fromEnd;
      context(fromEnd);
      let oldIndex = diff.isPartial ? hunk.deletionLineIndex : oldStart;
      let newIndex = diff.isPartial ? hunk.additionLineIndex : newStart;
      for (const content of hunk.hunkContent) {
        if (content.type === "context") {
          context(content.lines, oldIndex, newIndex);
          oldIndex += content.lines;
          newIndex += content.lines;
          continue;
        }
        const { deletions, additions } = content;
        if (layout === "unified") {
          for (let index = 0; index < deletions; index++) rows.push(++oldLine, oldIndex + index, 0, 0, false);
          for (let index = 0; index < additions; index++) rows.push(0, 0, ++newLine, newIndex + index, false);
        } else {
          for (let index = 0; index < Math.max(deletions, additions); index++)
            rows.push(index < deletions ? ++oldLine : 0, oldIndex + index, index < additions ? ++newLine : 0, newIndex + index, false);
        }
        oldIndex += deletions;
        newIndex += additions;
      }
    });
    if (diff.hunks.length && !diff.isPartial)
      context(unfold(diff.hunks.length, Math.min(diff.deletionLines.length - oldLine, diff.additionLines.length - newLine)).fromStart);
    return rows;
  }

  private push(oldLine: number, oldIndex: number, newLine: number, newIndex: number, unchanged: boolean): void {
    const row = this.unchanged.length;
    this.lines.deletions.push(oldLine);
    this.lines.additions.push(newLine);
    this.texts.deletions.push(oldIndex);
    this.texts.additions.push(newIndex);
    this.unchanged.push(unchanged);
    if (oldLine) this.rows.deletions.set(oldLine, row);
    if (newLine) this.rows.additions.set(newLine, row);
  }

  get count(): number {
    return this.unchanged.length;
  }

  rowOf(side: DiffSide, line: number): number | undefined {
    return this.rows[side].get(line);
  }

  has(row: number, column: DiffColumn): boolean {
    if (column === "all") return true;
    return column === "removed" ? !this.lines.additions[row] : this.lines[column][row] > 0;
  }

  text(row: number, column: DiffColumn): string {
    const side = this.sideOf(row, column);
    return cleanLastNewline(this.source[side][this.texts[side][row]] ?? "");
  }

  /** Where a row's text starts, named the way a selection keeps it. */
  point(id: string, row: number, column: DiffColumn, character = 0): DiffPoint {
    const side = this.sideOf(row, column);
    return { id, side, line: this.lines[side][row], character };
  }

  /** A row's line on one side, 0 without one. */
  line(row: number, side: DiffSide): number {
    return this.lines[side][row];
  }

  isUnchanged(row: number): boolean {
    return this.unchanged[row];
  }

  private sideOf(row: number, column: DiffColumn): DiffSide {
    if (column === "deletions" || column === "removed") return "deletions";
    return column === "additions" || this.lines.additions[row] ? "additions" : "deletions";
  }
}

/** Puts a selection's ends in reading order. Null once an end's line isn't
 *  drawn any more. */
export function resolveDiffRange(
  anchor: DiffPoint,
  focus: DiffPoint,
  { layout, order, rows, removedOnly }: {
    layout: DiffLayout;
    order: (id: string) => number;
    rows: (id: string) => DiffRows | null | undefined;
    /** The editable diff keeps removed lines apart from the text. */
    removedOnly?: boolean;
  },
): DiffRange | null {
  const locate = (point: DiffPoint) => {
    const row = rows(point.id)?.rowOf(point.side, point.line);
    return row === undefined ? null : { ...point, row, file: order(point.id) };
  };
  const from = locate(anchor);
  const to = locate(focus);
  if (!from || !to) return null;
  const column: DiffColumn = layout === "split" ? (from.side === to.side ? from.side : "additions") : removedOnly ? "removed" : "all";
  const backward =
    (from.file - to.file || from.row - to.row ||
      Number(from.side === "additions") - Number(to.side === "additions") ||
      from.character - to.character) > 0;
  const [first, last] = backward ? [to, from] : [from, to];
  // An end on the other side has no letter in this one: its whole line counts.
  const other = (point: DiffPoint) => layout === "split" && point.side !== column;
  return {
    column,
    start: { id: first.id, row: first.row, character: other(first) ? 0 : first.character },
    end: { id: last.id, row: last.row, character: other(last) ? Infinity : last.character },
    backward,
  };
}

/** What a selection copies: its lines as they stand in the files, with the
 *  file names between them. `files` runs from the first selected to the last,
 *  folded ones and those without text as null. */
export function selectedDiffText(range: DiffRange, files: readonly { id: string; rows: DiffRows | null }[]): string {
  const blocks: { id: string; text: string }[] = [];
  files.forEach(({ id, rows }, index) => {
    if (!rows) return;
    const from = index === 0 ? range.start.row : 0;
    const to = index === files.length - 1 ? range.end.row : rows.count - 1;
    const lines: string[] = [];
    for (let row = from; row <= to; row++) {
      if (!rows.has(row, range.column)) continue;
      let text = rows.text(row, range.column);
      if (index === files.length - 1 && row === range.end.row) text = text.slice(0, range.end.character);
      if (index === 0 && row === range.start.row) text = text.slice(range.start.character);
      lines.push(text);
    }
    const text = lines.join("\n");
    if (text) blocks.push({ id, text });
  });
  return blocks.map(({ id, text }, index) => (index ? `\n\n${id}\n${text}` : text)).join("");
}

/** The lines of one file a selection covers, as a message names them. `removed`
 *  marks numbers of the old file: they stand for removed lines alone, and for
 *  the left side unless the new file has the very same lines. */
export function selectedDiffLines(
  { start, end, column }: DiffRange,
  rows: DiffRows,
): { start: number; end: number; removed: boolean } | null {
  // A selection that starts after a line's text or stops before it takes
  // nothing of that line.
  const from = start.row + Number(start.character > 0 && start.character >= rows.text(start.row, column).length);
  const to = end.row - Number(end.character === 0);
  const taken: number[] = [];
  for (let row = from; row <= to; row++) if (rows.has(row, column)) taken.push(row);
  const on = (side: DiffSide) => {
    const lines = taken.map((row) => rows.line(row, side)).filter(Boolean);
    return lines.length ? { start: lines[0], end: lines[lines.length - 1] } : null;
  };
  const [old, now] = [on("deletions"), on("additions")];
  const isNew = now && (column !== "deletions" ||
    (taken.every((row) => rows.isUnchanged(row)) && now.end - now.start === old!.end - old!.start));
  return isNew ? { ...now, removed: false } : old && { ...old, removed: true };
}

/** Finds the selected rows again after their file changed, or null when they
 *  aren't there one after the other any more. */
export function moveSelectedRows(
  old: DiffRows,
  next: DiffRows,
  column: DiffColumn,
  from: number,
  to: number,
): { from: number; to: number } | null {
  const read = (rows: DiffRows) => {
    const at: number[] = [];
    const texts: string[] = [];
    for (let row = 0; row < rows.count; row++) {
      if (!rows.has(row, column)) continue;
      at.push(row);
      texts.push(rows.text(row, column));
    }
    return { at, texts };
  };
  const was = read(old);
  const now = read(next);
  const first = was.at.findIndex((row) => row >= from);
  let last = was.at.length - 1;
  while (last >= 0 && was.at[last] > to) last--;
  if (first < 0 || last < first) return null;
  const found = (index: number) => ({ from: now.at[index], to: now.at[index + last - first] });
  const shortest = Math.min(was.texts.length, now.texts.length);
  let same = 0;
  while (same < shortest && was.texts[same] === now.texts[same]) same++;
  if (last < same) return found(first);
  let tail = 0;
  while (tail < shortest && was.texts[was.texts.length - 1 - tail] === now.texts[now.texts.length - 1 - tail]) tail++;
  if (first >= was.texts.length - tail) return found(first + now.texts.length - was.texts.length);
  // Changes on both sides of it: the nearest place with the same lines.
  const all = `\n${now.texts.join("\n")}\n`;
  const block = `\n${was.texts.slice(first, last + 1).join("\n")}\n`;
  let best = -1;
  let line = 0;
  let scanned = 0;
  for (let offset = all.indexOf(block); offset >= 0; offset = all.indexOf(block, offset + 1)) {
    for (; scanned < offset; scanned++) if (all.charCodeAt(scanned) === 10) line++;
    if (best >= 0 && Math.abs(line - first) >= Math.abs(best - first)) break;
    best = line;
  }
  return best < 0 ? null : found(best);
}
