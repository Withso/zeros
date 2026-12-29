// Find in one xterm, for the find bar. It searches the buffer that is showing
// and draws with the CSS Custom Highlight API instead of xterm decorations or
// its selection: xterm 6 cannot take a decoration back once a program erases
// its line (`ESC[J`), and a selection would bring up "Add to chat". The
// highlights are worked out again from the rows on screen whenever xterm
// redraws them, so output, trimming, a resize or another buffer cannot leave
// one on the wrong text.

import type { IBuffer, IBufferCell, IBufferLine, IDisposable, IMarker, Terminal } from "@xterm/xterm";
import { parseFindQuery } from "@/renderer/shared/lib/find-query";
import { NO_FIND_RESULT, type FindResult } from "@/renderer/shared/ui/find-bar";
import { createFindHighlights } from "@/renderer/shared/ui/find-highlights";

/** Under steady output the search runs again at most this often, and never
 * for more than a tenth of the time. */
const REFRESH_MS = 200;
const REFRESH_COST_FACTOR = 10;

interface TerminalMatch {
  /** First buffer row of the line of text, which soft wraps may continue. */
  line: number;
  /** Where the match starts in that text. A resize does not change it. */
  at: number;
  /** The buffer row the match starts on, and where in the text of that row. */
  row: number;
  column: number;
  length: number;
}

/** The current match. Its marker follows the line as the buffer moves. */
type CurrentMatch = TerminalMatch & { index: number; marker: IMarker };

/** Accents, and marks such as the one some files begin with. */
const NO_WIDTH = /[\p{M}\p{Cf}]/u;

/** The text of a row as xterm draws it, which leaves out a cell without width. */
function readRow(line: IBufferLine, trimRight: boolean): string {
  const text = line.translateToString(trimRight);
  if (!NO_WIDTH.test(text)) return text;
  let drawn = "";
  let cell: IBufferCell | undefined;
  for (let x = 0; x < line.length; x++) {
    cell = line.getCell(x, cell);
    if (cell?.getWidth()) drawn += cell.getChars() || " ";
  }
  return trimRight ? drawn.trimEnd() : drawn;
}

/** A line of text joined across its soft wraps, and where each row starts in it. */
function readLine(buffer: IBuffer, first: number): { text: string; rows: number[] } {
  const rows: number[] = [];
  let text = "";
  for (let row = first; ; row++) {
    const line = buffer.getLine(row);
    if (!line) break;
    rows.push(text.length);
    // Past its length a buffer still returns rows left from before a resize.
    const next = row + 1 < buffer.length ? buffer.getLine(row + 1) : undefined;
    if (!next?.isWrapped) {
      text += readRow(line, true);
      break;
    }
    const part = readRow(line, false);
    // A wide character that did not fit left the last cell of this row empty.
    const last = line.getCell(line.length - 1);
    const pad = next.getCell(0)?.getWidth() === 2 && last?.getWidth() === 1 && !last.getChars();
    text += pad ? part.slice(0, -1) : part;
  }
  return { text, rows };
}

export function searchBuffer(buffer: IBuffer, pattern: RegExp): TerminalMatch[] {
  const matches: TerminalMatch[] = [];
  for (let line = 0; line < buffer.length; ) {
    const { text, rows } = readLine(buffer, line);
    if (text.search(pattern) >= 0) {
      let part = 0;
      for (const { index: at, 0: words } of text.matchAll(pattern)) {
        while (part + 1 < rows.length && rows[part + 1]! <= at) part++;
        matches.push({ line, at, row: line + part, column: at - rows[part]!, length: words.length });
      }
    }
    line += Math.max(1, rows.length);
  }
  return matches;
}

/** The first match for which `after` holds; matches are in reading order. */
function firstIndex(matches: TerminalMatch[], after: (match: TerminalMatch) => boolean): number {
  let low = 0;
  let high = matches.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (after(matches[middle]!)) high = middle;
    else low = middle + 1;
  }
  return low;
}

/** Ranges over a drawn row for `[from, to)` spans of its text, in order. */
function rowRanges(row: Element, spans: ReadonlyArray<readonly [number, number]>): StaticRange[] {
  const ranges: StaticRange[] = [];
  const nodes = row.ownerDocument.createTreeWalker(row, NodeFilter.SHOW_TEXT);
  let node = nodes.nextNode() as Text | null;
  let start = 0;
  const seek = (offset: number) => {
    while (node && start + node.length < offset) {
      start += node.length;
      node = nodes.nextNode() as Text | null;
    }
    return node && { node, offset: offset - start };
  };
  for (const [from, to] of spans) {
    const begin = seek(from);
    const end = begin && seek(to);
    if (!end) break; // xterm draws no trailing blanks.
    ranges.push(new StaticRange({
      startContainer: begin.node, startOffset: begin.offset, endContainer: end.node, endOffset: end.offset,
    }));
  }
  return ranges;
}

export interface TerminalFindPlace {
  /** Whether the bar, in its usual place, hides what a screen row shows left of `endCell`. */
  covers(screenRow: number, endCell: number): boolean;
  /** The current match is where the bar usually is, and nothing can scroll it away. */
  moveAside(aside: boolean): void;
}

export class TerminalSearch {
  private pattern: RegExp | null = null;
  private matches: TerminalMatch[] = [];
  private current: CurrentMatch | null = null;
  /** What the person is looking at, to tell their scrolling from output's. */
  private view: { baseY: number; top: number; showsMatch: boolean } | null = null;
  /** The lines on screen as last read. One can be as long as a file, and
   * scrolling or selecting draws them again and again. */
  private readonly drawn = new Map<number, { rows: number[]; end: number; found: { from: number; to: number }[] }>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private frame = 0;
  private aside = false;
  private searchMs = 0;
  private result = NO_FIND_RESULT;
  private readonly highlights = createFindHighlights();
  private readonly redraws = new MutationObserver(() => this.draw());
  private readonly listeners: IDisposable[];

  constructor(
    private readonly term: Terminal,
    private readonly onResult: (result: FindResult) => void,
    private readonly bar: TerminalFindPlace,
  ) {
    // Selection, hover and focus redraw rows without an xterm event.
    const rows = this.drawnRows();
    if (rows) this.redraws.observe(rows, { childList: true, subtree: true });
    this.listeners = [
      term.onScroll(() => this.noteScroll()),
      term.onWriteParsed(() => {
        if (!this.pattern) return;
        this.drawn.clear();
        this.holdView();
        this.timer ??= setTimeout(() => this.refresh(), Math.max(REFRESH_MS, this.searchMs * REFRESH_COST_FACTOR));
      }),
      term.onResize(() => {
        if (!this.pattern) return;
        const showedMatch = this.view?.showsMatch;
        this.refresh();
        if (showedMatch) this.revealWhenLaidOut();
      }),
      term.buffer.onBufferChange(() => {
        // Another screen, or an emptied one: what follows is written to it.
        this.matches = [];
        this.drawn.clear();
        this.select(-1);
        this.timer ??= setTimeout(() => this.refresh());
      }),
    ];
  }

  dispose(): void {
    clearTimeout(this.timer);
    cancelAnimationFrame(this.frame);
    this.redraws.disconnect();
    for (const listener of this.listeners) listener.dispose();
    this.current?.marker.dispose();
    this.highlights.clear();
  }

  /** Typing on keeps the match it is on while that still matches. */
  find(query: string): void {
    const place = this.place();
    this.pattern = parseFindQuery(query)?.pattern ?? null;
    this.search();
    const same = place ? this.indexFrom(place) : -1;
    const kept = this.matches[same];
    this.select(kept && kept.line === place?.line && kept.at === place.at ? same : this.nearest());
    this.reveal();
    this.draw();
  }

  step(direction: 1 | -1): void {
    if (this.timer !== undefined) this.refresh();
    if (!this.current) return;
    const total = this.matches.length;
    this.select((this.current.index + direction + total) % total);
    this.reveal();
    this.draw();
  }

  private get buffer(): IBuffer {
    return this.term.buffer.active;
  }

  private drawnRows(): Element | null | undefined {
    return this.term.element?.querySelector(".xterm-rows");
  }

  private search(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.drawn.clear();
    const started = performance.now();
    this.matches = this.pattern ? searchBuffer(this.buffer, this.pattern) : [];
    this.searchMs = performance.now() - started;
  }

  /** New output changes the list and the count, never the view. */
  private refresh(): void {
    const place = this.place();
    this.search();
    this.select(place ? Math.min(this.indexFrom(place), this.matches.length - 1) : this.nearest());
    this.draw();
  }

  /** Where the current match is. A program that redraws its screen erases the
   * marked line and usually writes it again in the same place, so a line lost
   * on screen keeps its place. */
  private place(): { line: number; at: number } | null {
    if (!this.current) return null;
    const { marker, line, at } = this.current;
    if (!marker.isDisposed) return { line: marker.line, at };
    const { viewportY } = this.buffer;
    return line >= viewportY && line < viewportY + this.term.rows ? { line, at } : null;
  }

  private indexFrom({ line, at }: { line: number; at: number }): number {
    return firstIndex(this.matches, (match) => match.line > line || (match.line === line && match.at >= at));
  }

  /** The lowest match on screen, else the closest above it, else below. */
  private nearest(): number {
    if (!this.matches.length) return -1;
    const bottom = this.buffer.viewportY + this.term.rows;
    return Math.max(0, firstIndex(this.matches, (match) => match.row >= bottom) - 1);
  }

  private select(index: number): void {
    this.current?.marker.dispose();
    const match = this.matches[index];
    const { baseY, cursorY } = this.buffer;
    this.current = match ? { ...match, index, marker: this.term.registerMarker(match.line - baseY - cursorY) } : null;
    this.noteView();
    const result = { position: match ? index + 1 : 0, total: this.matches.length };
    if (result.position === this.result.position && result.total === this.result.total) return;
    this.result = result;
    this.onResult(result);
  }

  private reveal(): void {
    if (!this.current) return;
    const { row } = this.current;
    if (!this.onScreen() || this.covered()) {
      this.scrollTo(row - Math.floor(this.term.rows / 2));
      // The bar takes up half of a very low terminal.
      if (this.covered()) this.scrollTo(row - this.term.rows + 1);
    }
    this.moveBar(this.covered());
  }

  private moveBar(aside: boolean): void {
    this.aside = aside;
    this.bar.moveAside(aside);
  }

  private onScreen(): boolean {
    const screenRow = this.current ? this.current.row - this.buffer.viewportY : -1;
    return screenRow >= 0 && screenRow < this.term.rows;
  }

  private typing(): boolean {
    const { options, textarea } = this.term;
    return !options.disableStdin && !!textarea && document.activeElement === textarea;
  }

  private covered(): boolean {
    const { row, column, length } = this.current!;
    const line = this.buffer.getLine(row);
    let cell = 0;
    for (let left = column + length; left > 0 && cell < this.term.cols; ) {
      const at = line?.getCell(cell);
      left -= at?.getChars().length || 1;
      cell += at?.getWidth() || 1;
    }
    return this.bar.covers(row - this.buffer.viewportY, cell);
  }

  /** xterm scrolls by a distance from where its scroll bar is, which can be
   * behind the buffer. The first call brings it up to date. */
  private scrollTo(row: number): void {
    const top = Math.min(Math.max(0, row), this.buffer.baseY);
    for (let tries = 0; tries < 2 && this.buffer.viewportY !== top; tries++) this.term.scrollToLine(top);
  }

  /** After a resize xterm takes its new height in the next frame, and cannot
   * scroll to every row before. */
  private revealWhenLaidOut(): void {
    cancelAnimationFrame(this.frame);
    this.frame = requestAnimationFrame(() => {
      this.frame = requestAnimationFrame(() => this.reveal());
    });
  }

  private noteView(): void {
    const { baseY, viewportY: top } = this.buffer;
    this.view = this.current && { baseY, top, showsMatch: this.onScreen() };
    // The bar would hide the prompt at the bottom for longer than it has to.
    if (this.aside && (!this.view?.showsMatch || this.typing() || !this.covered())) this.moveBar(false);
  }

  /** The view moved over a buffer that did not, so the person moved it. */
  private noteScroll(): void {
    if (this.view && this.current?.marker.line === this.current?.line && this.buffer.baseY === this.view.baseY) this.noteView();
  }

  /** At the bottom a terminal follows its output. While that shows the current
   * match, the rows on screen stay, as xterm keeps them once scrolled up. Who
   * types in the terminal wants to see what comes of it. */
  private holdView(): void {
    const { current, view } = this;
    if (!current || !view || current.marker.isDisposed) return;
    const moved = current.marker.line - current.line;
    current.line += moved;
    current.row += moved;
    if (view.showsMatch && !this.typing()) this.scrollTo(view.top + moved);
    this.noteView();
  }

  private readDrawn(line: number) {
    let read = this.drawn.get(line);
    if (!read) {
      const { text, rows } = readLine(this.buffer, line);
      const found = Array.from(text.matchAll(this.pattern!), (match) => ({ from: match.index, to: match.index + match[0].length }));
      this.drawn.set(line, read = { rows, end: text.length, found });
    }
    return read;
  }

  private draw(): void {
    const others: AbstractRange[] = [];
    const strong: AbstractRange[] = [];
    const screen = this.drawnRows();
    if (screen && this.pattern) {
      const { buffer, current } = this;
      const top = buffer.viewportY;
      const bottom = top + this.term.rows;
      let line = top;
      while (line > 0 && buffer.getLine(line)?.isWrapped) line--;
      while (line < bottom) {
        const { rows, end, found } = this.readDrawn(line);
        if (!rows.length) break;
        const at = current && current.marker.line === line ? current.at : -1;
        for (let part = Math.max(0, top - line); found.length && part < rows.length && line + part < bottom; part++) {
          const row = screen.children[line + part - top];
          const from = rows[part]!;
          const to = rows[part + 1] ?? end;
          const here = found.filter((match) => match.from < to && match.to > from);
          const spans = (current: boolean) => here
            .filter((match) => (match.from === at) === current)
            .map((match) => [Math.max(match.from, from) - from, Math.min(match.to, to) - from] as const);
          if (!row) continue;
          others.push(...rowRanges(row, spans(false)));
          strong.push(...rowRanges(row, spans(true)));
        }
        line += rows.length;
      }
    }
    this.highlights.paint(others, strong);
  }
}
