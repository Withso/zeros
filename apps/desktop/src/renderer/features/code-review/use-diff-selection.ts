import { useEffect, useLayoutEffect, useState, type RefObject } from "react";
import type { CodeViewItem, CodeViewScrollTarget, FileContents, FileDiffMetadata } from "@pierre/diffs";
import type { Editor, EditorSelection, Position } from "@pierre/diffs/edit";
import {
  DiffRows,
  moveSelectedRows,
  resolveDiffRange,
  selectedDiffLines,
  selectedDiffText,
  type DiffColumn,
  type DiffLayout,
  type DiffPoint,
  type DiffRange,
  type DiffSide,
  type UnfoldedLines,
} from "./diff-selection";

type Item = CodeViewItem<unknown>;

interface DiffView {
  getInstance(): {
    getItem(id: string): Item | undefined;
    getRenderedItems(): readonly { id: string; element: HTMLElement; instance: unknown }[];
    scrollTo(target: CodeViewScrollTarget): void;
    render(immediate?: boolean): void;
  } | undefined;
}

interface DiffSelectionOptions {
  active: boolean;
  view: RefObject<DiffView | null>;
  items: readonly Item[];
  layout: DiffLayout;
  /** What a card without a diff shows: a file's own lines, a picture or a
   *  message, or nothing yet. */
  shows?: (file: FileContents) => "lines" | "other" | "loading";
  /** Reads a card that shows nothing yet. Null when it has no lines. */
  load?: (id: string) => Promise<FileDiffMetadata | FileContents | null>;
  onCopyFailed?: (error: unknown) => void;
  /** The editable diff's editor. It owns the selection of its text; removed
   *  lines aren't part of that text. */
  editor?: () => Pick<Editor, "getText" | "getViewState" | "setViewState"> | undefined;
}

/** The lines one file's selection covers, and where the drag that made it ended. */
export interface SelectedDiffLines {
  start: number;
  end: number;
  removed: boolean;
  rect(): DOMRect | null;
}

interface Boundary {
  node: Node;
  offset: number;
}

interface Ends {
  anchor: DiffPoint;
  focus: DiffPoint;
}

interface Held {
  source: FileDiffMetadata | FileContents | undefined;
  rows: DiffRows | null;
  loading: boolean;
}

interface Gesture {
  x: number;
  y: number;
  moved: boolean;
  /** Where the pointer went down, until the browser says so itself. */
  from: DiffPoint | null;
  /** Set while the editor owns the drag. */
  text?: { anchor: Position | null; lost: boolean };
}

const EXTENDS = new Set(["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "Home", "End", "PageDown", "PageUp"]);
const EDITABLE = "input, textarea, [contenteditable]:not([contenteditable='false'])";

const sameLine = (a: DiffPoint, b: DiffPoint) => a.id === b.id && a.side === b.side && a.line === b.line;
const samePoint = (a: DiffPoint | null | undefined, b: DiffPoint | null | undefined) =>
  !!a && !!b && sameLine(a, b) && a.character === b.character;
const isSide = (column: DiffColumn): column is DiffSide => column === "additions" || column === "deletions";
const samePosition = (a: Position, b: Position) => a.line === b.line && a.character === b.character;
const clamp = (value: number, from: number, to: number) => Math.min(Math.max(value, from), to);
const sourceOf = (item: Item) => (item.type === "diff" ? item.fileDiff : item.file);
export const rowPoint = (row: HTMLElement) => ({
  side: row.dataset.lineType === "change-deletion" || row.closest("[data-deletions]") ? ("deletions" as const) : ("additions" as const),
  line: Number(row.dataset.line),
});
const closestRow = (node: Node) =>
  (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>("[data-line]") ?? null;

function charactersBefore(row: HTMLElement, { node, offset }: Boundary): number {
  const range = new Range();
  range.setStart(row, 0);
  range.setEnd(node, offset);
  return range.toString().length;
}

function boundaryIn(row: HTMLElement, character: number): Boundary {
  const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
  let left = character;
  for (let text = walker.nextNode() as Text | null; text; text = walker.nextNode() as Text | null) {
    if (left <= text.length) return { node: text, offset: left };
    left -= text.length;
  }
  return { node: row, offset: row.childNodes.length };
}

/** The browser's own answer for the letter under a point. Beside the text it is
 *  the row's nearer end. */
function boundaryUnder(row: HTMLElement, x: number, y: number): Boundary {
  const { left, right, top, bottom } = row.getBoundingClientRect();
  const caret = document.caretPositionFromPoint(clamp(x, left + 1, right - 1), clamp(y, top + 1, bottom - 1), {
    shadowRoots: [row.getRootNode() as ShadowRoot],
  });
  if (caret && row.contains(caret.offsetNode)) return { node: caret.offsetNode, offset: caret.offset };
  return boundaryIn(row, x < (left + right) / 2 ? 0 : Infinity);
}

/** Whether `node` is under `root`, shadow trees included. */
function within(root: HTMLElement, node: Node | null): boolean {
  while (node) {
    if (root.contains(node)) return true;
    const tree = node.getRootNode();
    node = tree instanceof ShadowRoot ? tree.host : null;
  }
  return false;
}

/** The viewer keeps what it unfolded, and the diff its editor changes, to itself. */
export function drawnDiff(instance: unknown, diff: FileDiffMetadata): { diff: FileDiffMetadata; unfolded: UnfoldedLines } {
  const drawn = instance as {
    options?: { expandUnchanged?: boolean };
    hunksRenderer?: { getExpandedHunksMap?(): UnfoldedLines };
    getLatestDiff?(): FileDiffMetadata | undefined;
  } | undefined;
  return {
    diff: drawn?.getLatestDiff?.() ?? diff,
    unfolded: drawn?.options?.expandUnchanged ? true : drawn?.hunksRenderer?.getExpandedHunksMap?.(),
  };
}

/** The text selection of a diff that draws only the lines near the screen.
 *  The browser moves an end whose row is taken away, so this keeps both ends
 *  by file, side, line and letter, and puts the browser's selection back on
 *  what is drawn after each redraw. */
class DiffSelection {
  private scroller: HTMLElement | null = null;
  private ends: Ends | null = null;
  /** The ends as the browser has them: cut to the drawn rows. */
  private placed: Ends | null = null;
  /** Where the browser left its selection while no line is drawn. */
  private parked: Boundary | null = null;
  private gesture: Gesture | null = null;
  /** The lines of every selected file as they were when they were selected. */
  private readonly held = new Map<string, Held>();
  private readonly instances = new Map<string, unknown>();
  private rowCache = new WeakMap<object, { key: string; hunks: unknown; rows: DiffRows }>();
  private positions: Map<string, number> | null = null;
  private steered: EditorSelection | null = null;
  /** A click inside the selection, which leaves the browser without a caret. */
  private clicked: DiffPoint | null = null;
  private readonly marked = new Set<HTMLElement>();
  private queued = false;

  constructor(private options: DiffSelectionOptions) {}

  connect(scroller: HTMLElement): () => void {
    this.scroller = scroller;
    selections.add(this);
    const dispose = new AbortController();
    const { signal } = dispose;
    scroller.addEventListener("pointerdown", this.onPointerDown, { capture: true, signal });
    scroller.addEventListener("scroll", this.onScroll, { capture: true, passive: true, signal });
    document.addEventListener("pointermove", this.onPointerMove, { capture: true, passive: true, signal });
    document.addEventListener("pointerup", this.onPointerUp, { capture: true, signal });
    document.addEventListener("pointercancel", this.onPointerUp, { capture: true, signal });
    document.addEventListener("selectionchange", this.onSelectionChange, { signal });
    document.addEventListener("keydown", this.onKeyDown, { capture: true, signal });
    // Before the editor's own handler, which copies drawn removed lines only.
    document.addEventListener("copy", this.onCopy, { capture: true, signal });
    return () => {
      dispose.abort();
      selections.delete(this);
      this.forget();
      this.gesture = null;
      this.scroller = null;
    };
  }

  update(options: DiffSelectionOptions): void {
    const last = this.options;
    this.options = options;
    if (last.items !== options.items) {
      this.positions = null;
      for (const id of this.instances.keys()) if (this.position(id) < 0) this.instances.delete(id);
    }
    if (!this.ends) return;
    if (!options.active || last.layout !== options.layout) this.end();
    else if (last.items !== options.items) this.follow();
  }

  /** Runs after the viewer finished drawing, before the browser reports what that
   *  did to its selection. */
  readonly redrawn = (): void => {
    if (this.queued) return;
    this.queued = true;
    queueMicrotask(() => {
      this.queued = false;
      this.redraw();
    });
  };

  lines(): SelectedDiffLines | null {
    const text = this.editorSelection();
    if (text) {
      const { start, end } = text;
      // A line whose text it only touches isn't selected.
      const touches = start.character > 0 && textBetween(this.options.editor!()!.getText(), text).startsWith("\n");
      const first = start.line + (touches ? 2 : 1);
      const last = end.character ? end.line + 1 : end.line;
      return last < first ? null : { start: first, end: last, removed: false, rect: this.endRect };
    }
    const range = this.range();
    if (!range || range.start.id !== range.end.id || this.isEmpty(range)) return null;
    const lines = selectedDiffLines(range, this.rows(range.start.id)!);
    return lines && { ...lines, rect: this.endRect };
  }

  private readonly endRect = (): DOMRect | null => {
    const text = this.editorSelection();
    const end = text ? this.editorPoint(text.direction === -1 ? text.start : text.end) : this.ends?.focus;
    const row = end && this.rowElement(end);
    if (!row) return null;
    const { node, offset } = boundaryIn(row, end.character);
    const caret = new Range();
    caret.setStart(node, offset);
    const rect = caret.getBoundingClientRect();
    return rect.height ? rect : row.getBoundingClientRect();
  };

  isIn(root: HTMLElement): boolean {
    return !!this.scroller && this.options.active && root.contains(this.scroller) &&
      this.scroller.getClientRects().length > 0 && !this.scroller.closest("[inert]");
  }

  private readonly onPointerDown = (event: PointerEvent): void => {
    this.steered = null;
    if (event.button !== 0) return;
    const row = event.composedPath().find((node) => node instanceof HTMLElement && node.matches("[data-line]")) as HTMLElement | undefined;
    if (!row) return;
    this.mark(null);
    this.held.clear();
    // The editor changes its diff in place.
    if (this.options.editor && !this.ends) this.rowCache = new WeakMap();
    const from = this.pointUnder(event.clientX, event.clientY);
    // Shift keeps the first end, which may be off screen by now.
    this.gesture = { x: event.clientX, y: event.clientY, moved: false, from: event.shiftKey && this.ends ? null : from };
    const editor = this.options.editor?.();
    if (!editor || rowPoint(row).side === "deletions") return;
    this.forget();
    const previous = event.shiftKey ? editor.getViewState().selections?.at(-1) : undefined;
    const anchor = previous
      ? previous.direction === -1 ? previous.end : previous.start
      : from && { line: from.line - 1, character: from.character };
    this.gesture.text = { anchor, lost: !!previous && !!anchor && !this.rowElement(this.editorPoint(anchor)) };
    this.gesture.moved = !!previous;
  };

  private readonly onPointerMove = (event: PointerEvent): void => {
    const { gesture } = this;
    if (!gesture) return;
    const { moved } = gesture;
    gesture.moved ||= Math.abs(event.clientX - gesture.x) + Math.abs(event.clientY - gesture.y) > 2;
    gesture.x = event.clientX;
    gesture.y = event.clientY;
    if (gesture.text) {
      if (gesture.text.lost) this.steer();
    } else if (moved && this.options.editor) {
      // The browser doesn't extend a removed line's selection over the text
      // between it and the next. Selected at the first move, that text would
      // be dragged away instead.
      this.track(gesture);
      this.holdSpan();
      this.place();
    }
  };

  private readonly onPointerUp = (event: PointerEvent): void => {
    const { gesture } = this;
    if (!gesture) return;
    if (event.type === "pointerup") {
      gesture.x = event.clientX;
      gesture.y = event.clientY;
    }
    if (gesture.text) {
      if (gesture.text.lost) this.steer();
      this.gesture = null;
      return;
    }
    if (gesture.moved && this.options.editor) this.track(gesture);
    else this.read();
    this.clicked = gesture.moved || event.shiftKey ? null : gesture.from;
    this.gesture = null;
    this.settle();
  };

  private readonly onSelectionChange = (): void => {
    if (this.steered) {
      // The editor takes what the browser has left of the selection for new.
      setTimeout(this.steerAgain);
      return;
    }
    if (this.gesture?.text) return;
    this.read();
    if (!this.gesture) this.settle();
  };

  /** A key that moves the end off screen also scrolls, and the redraw comes
   *  before the browser reports the new end. */
  private readonly onScroll = (): void => {
    if (!this.gesture && !this.steered && this.ends) this.read();
  };

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    this.steered = null;
    if (!event.shiftKey || !EXTENDS.has(event.key) || !this.ends || this.gesture || !this.ours()) return;
    const range = this.range();
    if (!range || this.isEmpty(range)) return;
    const { id, side, line } = this.ends.focus;
    if (this.rowElement(this.ends.focus)) return;
    // The browser extends from the drawn part's edge, so draw the real end.
    const view = this.options.view.current?.getInstance();
    view?.scrollTo({ type: "line", id, lineNumber: line, side, align: "nearest", behavior: "instant" });
    view?.render(true);
    this.redraw();
  };

  private readonly onCopy = (event: ClipboardEvent): void => {
    if (event.defaultPrevented || !event.clipboardData) return;
    const text = this.editorSelection();
    if (text) {
      // With its rows off screen the browser aims the copy past the editor.
      if (event.composedPath().some((node) => node instanceof Element && node.matches("[data-content]"))) return;
      this.write(event, textBetween(this.options.editor!()!.getText(), text));
      return;
    }
    if (!this.gesture) this.read();
    if (!this.ends || !this.ours()) return;
    const range = this.range();
    if (!range || this.isEmpty(range) || this.isDrawn(range)) return;
    const files = this.span(range).map((id) => ({ id, ...this.hold(id) }));
    if (!files.some(({ loading }) => loading)) {
      this.write(event, selectedDiffText(range, files));
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    // Whatever is copied until the files are read owns the clipboard: with the
    // keyboard or a menu anywhere in the window, or with a copy button.
    const newer = new AbortController();
    const { signal } = newer;
    const drop = () => newer.abort();
    window.addEventListener("copy", drop, { capture: true, signal });
    window.addEventListener("cut", drop, { capture: true, signal });
    navigator.clipboard.addEventListener("clipboardchange", drop, { signal });
    void Promise.all(files.map(async ({ id, rows, loading }) => {
      if (!loading) return { id, rows };
      const source = await this.options.load?.(id);
      return { id, rows: source ? this.rowsOf(id, source) : null };
    }))
      .then((loaded) => (signal.aborted ? undefined : navigator.clipboard.writeText(selectedDiffText(range, loaded))))
      .catch((error: unknown) => {
        if (!signal.aborted) this.options.onCopyFailed?.(error);
      })
      .finally(drop);
  };

  private write(event: ClipboardEvent, text: string): void {
    if (!text) return;
    event.clipboardData!.setData("text/plain", text);
    event.preventDefault();
    event.stopPropagation();
  }

  /** Takes over what the person did to the browser's selection. */
  private read(): void {
    const { gesture, ends, placed, clicked } = this;
    if (gesture?.moved && this.options.editor) return;
    const native = this.native();
    this.clicked = null;
    if (!native) {
      if (gesture) return;
      this.forget();
      if (clicked) this.ends = { anchor: clicked, focus: clicked };
      return;
    }
    if (!gesture && this.parked?.node === native.anchor.node && this.parked.offset === native.anchor.offset) return;
    const anchor = this.pointAt(native.anchor);
    const focus = this.pointAt(native.focus);
    const anchorStayed = samePoint(anchor, placed?.anchor);
    if (anchorStayed && samePoint(focus, placed?.focus)) return;
    // A selection of the editor's text is the editor's.
    if (!gesture && !anchorStayed && this.options.editor && anchor?.side !== "deletions") return this.forget();
    let next: Ends;
    if (gesture) {
      const pressed = gesture.from ?? ends?.anchor;
      if (!pressed || (gesture.from && !anchor && !focus)) return;
      // The press decides: a redraw under it makes the browser start again
      // somewhere else. By words it starts at a letter of the same line, and
      // Shift may turn the selection around.
      const first = anchor && (sameLine(anchor, pressed) || (!gesture.from && samePoint(anchor, ends?.focus))) ? anchor : pressed;
      next = { anchor: first, focus: focus ?? this.pointUnder(gesture.x, gesture.y) ?? first };
      gesture.from = null;
    } else {
      const first = anchorStayed && ends ? ends.anchor : anchor ?? this.edgeAt(native.anchor);
      const last = first && (samePoint(focus, placed?.focus) && ends ? ends.focus : focus ?? this.edgeAt(native.focus, true));
      if (!first || !last) return this.forget();
      next = { anchor: first, focus: last };
    }
    this.ends = next;
    this.placed = anchor && focus ? { anchor, focus } : null;
    this.holdSpan();
  }

  private redraw(): void {
    for (const { id, instance } of this.rendered()) this.instances.set(id, instance);
    const { gesture } = this;
    if (gesture?.text) {
      gesture.text.lost = true;
      if (gesture.moved) this.steer();
      return;
    }
    if (gesture?.moved) this.track(gesture);
    if (!this.ends) {
      this.mark(null);
      return;
    }
    if (!this.ours()) return this.forget();
    // Lines unfolded inside the selection are selected with it.
    for (const { id } of this.rendered()) {
      const held = this.held.get(id);
      const item = this.item(id);
      if (held && item && held.source === sourceOf(item)) held.rows = this.rowsOfItem(item);
    }
    this.holdSpan();
    this.place();
  }

  private track(gesture: Gesture): void {
    const focus = this.pointUnder(gesture.x, gesture.y);
    const anchor = gesture.from ?? this.ends?.anchor;
    if (!anchor || !focus) return;
    this.ends = { anchor, focus };
    gesture.from = null;
  }

  private settle(): void {
    if (!this.ends) return;
    const range = this.range();
    if (!range) return this.forget();
    // An end on a card without lines moves to the nearest line, for good: the
    // card may get other lines later.
    const keep = (own: DiffPoint, { id, row, character }: DiffRange["start"]) =>
      this.rows(own.id) ? own : this.rows(id)!.point(id, row, range.column, character);
    const [anchor, focus] = range.backward ? [range.end, range.start] : [range.start, range.end];
    this.ends = { anchor: keep(this.ends.anchor, anchor), focus: keep(this.ends.focus, focus) };
    this.holdSpan();
    this.place();
  }

  /** Finds the selection again after the list or a file changed. */
  private follow(): void {
    const range = this.range();
    if (!range) return this.end();
    const { start, end, column, backward } = range;
    const at = this.position(start.id);
    for (const [index, [id, held]] of [...this.held].entries()) {
      const listed = this.options.items[at + index];
      if (listed?.id !== id) return this.end();
      const item = this.item(id) ?? listed;
      const source = sourceOf(item);
      const isFirst = id === start.id;
      const isLast = id === end.id;
      if (item.collapsed && (isFirst || isLast)) return this.end();
      const isSame = held.source === source;
      const loading = this.isLoading(item);
      // Being read again: until then the selection is what was there.
      if (held.rows && (isSame ? !item.collapsed : loading)) continue;
      const rows = this.rowsOfItem(item);
      if (held.rows && !item.collapsed) {
        const moved = rows && moveSelectedRows(held.rows, rows, column, isFirst ? start.row : 0, isLast ? end.row : held.rows.count - 1);
        if (!moved || (!isLast && moved.to !== edgeRow(rows, column, -1)) || (!isFirst && moved.from !== edgeRow(rows, column, 1)))
          return this.end();
        if (isFirst) start.row = moved.from;
        if (isLast) end.row = moved.to;
      }
      this.held.set(id, { source, rows, loading });
    }
    const [anchor, focus] = (backward ? [end, start] : [start, end]).map(({ id, row, character }) =>
      this.held.get(id)!.rows!.point(id, row, column, character));
    this.ends = { anchor, focus };
    this.redrawn();
  }

  /** The selection's lines aren't there any more. */
  private end(): void {
    const ours = this.ours();
    this.forget();
    if (ours) document.getSelection()?.removeAllRanges();
  }

  private forget(): void {
    this.ends = null;
    this.placed = null;
    this.parked = null;
    this.held.clear();
    this.mark(null);
  }

  /** Puts the browser's selection on the drawn part of the ends. */
  private place(): void {
    const range = this.range();
    if (!range) return;
    const { start, end, column, backward } = range;
    const drawn = this.drawn(column);
    const past = (row: DrawnRow, point: DiffRange["start"]) => row.file - this.position(point.id) || row.row - point.row;
    const inside = drawn.filter((row) => past(row, start) >= 0 && past(row, end) <= 0);
    // Off screen, a caret stands at the edge the selection is behind.
    const below = drawn.find((row) => past(row, end) > 0);
    const from = inside[0] ?? below ?? drawn.at(-1);
    const to = inside.at(-1) ?? from;
    this.parked = from ? null : this.native()?.anchor ?? null;
    if (!from || !to) return;
    const letter = (row: DrawnRow, character: number) => Math.min(character, this.rows(row.id)!.text(row.row, column).length);
    const fromAt = letter(from, inside.length ? (past(from, start) ? 0 : start.character) : below ? 0 : Infinity);
    const toAt = inside.length ? letter(to, past(to, end) ? Infinity : end.character) : fromAt;
    const boundaries = [boundaryIn(from.element, fromAt), boundaryIn(to.element, toAt)];
    const points = [{ id: from.id, ...rowPoint(from.element), character: fromAt }, { id: to.id, ...rowPoint(to.element), character: toAt }];
    const [anchor, focus] = backward ? points.reverse() : points;
    const [base, extent] = backward ? boundaries.reverse() : boundaries;
    this.placed = { anchor, focus };
    if (!this.gesture) this.mark(start.id !== end.id && isSide(column) ? column : null);
    const native = this.native();
    if (native && samePoint(this.pointAt(native.anchor), anchor) && samePoint(this.pointAt(native.focus), focus)) return;
    document.getSelection()?.setBaseAndExtent(base.node, base.offset, extent.node, extent.offset);
  }

  /** Across files in two columns the browser also paints the other side. */
  private mark(side: DiffColumn | null): void {
    if (!side) {
      for (const element of this.marked) delete element.dataset.selectedSide;
      this.marked.clear();
      return;
    }
    for (const { element } of this.rendered()) {
      element.dataset.selectedSide = side;
      this.marked.add(element);
    }
  }

  /** Extends the editor's own selection once a redraw took its first line. */
  private steer(): void {
    const { gesture } = this;
    const editor = this.options.editor?.();
    if (!gesture?.text?.anchor || !gesture.moved || !editor) return;
    const point = this.pointUnder(gesture.x, gesture.y);
    if (!point || point.side === "deletions") return;
    const { anchor } = gesture.text;
    const focus = { line: point.line - 1, character: point.character };
    const backward = (focus.line - anchor.line || focus.character - anchor.character) < 0;
    this.steered = { start: backward ? focus : anchor, end: backward ? anchor : focus, direction: backward ? -1 : 1 };
    editor.setViewState({ ...editor.getViewState(), selections: [this.steered] });
  }

  private readonly steerAgain = (): void => {
    const editor = this.options.editor?.();
    if (!this.steered || !editor) return;
    const state = editor.getViewState();
    const now = state.selections?.at(-1);
    if (now && samePosition(now.start, this.steered.start) && samePosition(now.end, this.steered.end)) return;
    editor.setViewState({ ...state, selections: [this.steered] });
  };

  private editorSelection(): EditorSelection | null {
    const editor = this.options.editor?.();
    if (!editor || this.ends) return null;
    if (!this.rendered().some(({ element }) => element.shadowRoot?.activeElement?.matches("[data-content]"))) return null;
    const selection = editor.getViewState().selections?.at(-1);
    return selection && !samePosition(selection.start, selection.end) ? selection : null;
  }

  /** A place in the editor's text, in the one file it has. */
  private editorPoint({ line, character }: Position): DiffPoint {
    return { id: this.options.items[0].id, side: "additions", line: line + 1, character };
  }

  /** The browser's selection still belongs to this diff. */
  private ours(): boolean {
    const native = this.native();
    if (!native || !this.scroller || !within(this.scroller, native.anchor.node)) return false;
    let focused = document.activeElement;
    while (focused?.shadowRoot?.activeElement) focused = focused.shadowRoot.activeElement;
    return !focused?.matches(EDITABLE) || this.rendered().some(({ element }) => element.shadowRoot === focused!.getRootNode());
  }

  private native(): { anchor: Boundary; focus: Boundary } | null {
    const selection = document.getSelection();
    if (!selection?.rangeCount) return null;
    const shadowRoots = this.rendered().flatMap(({ element }) => element.shadowRoot ?? []);
    if (!shadowRoots.length) return null;
    const range = selection.getComposedRanges({ shadowRoots })[0];
    if (!range) return null;
    const start = { node: range.startContainer, offset: range.startOffset };
    const end = { node: range.endContainer, offset: range.endOffset };
    return selection.direction === "backward" ? { anchor: end, focus: start } : { anchor: start, focus: end };
  }

  private pointAt(boundary: Boundary): DiffPoint | null {
    const row = closestRow(boundary.node);
    const id = row && this.idOf(row);
    return row && id !== undefined && id !== null ? { id, ...rowPoint(row), character: charactersBefore(row, boundary) } : null;
  }

  /** The line a boundary between lines stands for: Select all ends on a
   *  file's frame, and the keyboard can leave the list (`leaves`). */
  private edgeAt({ node, offset }: Boundary, leaves = false): DiffPoint | null {
    const id = this.idOf(node);
    if (id === undefined) {
      const { scroller } = this;
      if (!leaves || !scroller || within(scroller, node)) return null;
      const back = (scroller.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_PRECEDING) !== 0;
      const files = back ? this.options.items : [...this.options.items].reverse();
      const file = files.find((item) => this.rows(item.id)?.count);
      return file ? this.edgeOf(file.id, back ? 1 : -1) : null;
    }
    if (!this.rows(id)?.count) return null;
    const probe = new Range();
    probe.setStart(node, offset);
    const rows = this.rowElements(id);
    const next = rows.findIndex((row) => probe.comparePoint(row, 0) > 0);
    if (next < 0) return this.edgeOf(id, -1);
    return next === 0 ? this.edgeOf(id, 1) : { id, ...rowPoint(rows[next]), character: 0 };
  }

  private edgeOf(id: string, direction: 1 | -1): DiffPoint | null {
    const rows = this.rows(id);
    if (!rows?.count) return null;
    const column = this.options.layout === "split" ? (direction === 1 ? "deletions" : "additions") : "all";
    const row = edgeRow(rows, column, direction) ?? edgeRow(rows, "all", direction)!;
    const at = rows.has(row, column) ? column : "all";
    return rows.point(id, row, at, direction === 1 ? 0 : rows.text(row, at).length);
  }

  /** The letter under the pointer, or the nearest one while it is outside. */
  private pointUnder(x: number, y: number): DiffPoint | null {
    if (!this.scroller) return null;
    const bounds = this.scroller.getBoundingClientRect();
    const across = clamp(x, bounds.left + 1, bounds.left + this.scroller.clientWidth - 2);
    let height = clamp(y, bounds.top + 1, bounds.bottom - 2);
    const rendered = this.rendered();
    for (const { element } of rendered) {
      // A file's name covers the lines that scrolled under it.
      const name = element.querySelector(":scope > [slot^='header']")?.getBoundingClientRect();
      if (name && name.top <= height && height <= name.bottom) height = name.bottom + 1;
    }
    let nearest: HTMLElement | undefined;
    let distance = Infinity;
    for (const { id, element } of rendered) {
      const { left, width } = element.getBoundingClientRect();
      const side = x < left + width / 2 ? "deletions" : "additions";
      const rows = this.rowElements(id);
      const column = this.options.layout === "split" ? rows.filter((row) => rowPoint(row).side === side) : [];
      for (const row of column.length ? column : rows) {
        const rect = row.getBoundingClientRect();
        const away = Math.max(rect.top - height, height - rect.bottom, 0);
        if (away < distance) [nearest, distance] = [row, away];
      }
    }
    return nearest ? this.pointAt(boundaryUnder(nearest, across, height)) : null;
  }

  private rendered() {
    return this.options.view.current?.getInstance()?.getRenderedItems() ?? [];
  }

  /** The viewer's drawing of a file, also after it scrolled away. */
  private instance(id: string): unknown {
    return this.rendered().find((item) => item.id === id)?.instance ?? this.instances.get(id);
  }

  private item(id: string): Item | undefined {
    return this.options.view.current?.getInstance()?.getItem(id);
  }

  private idOf(node: Node): string | undefined {
    const tree = node.getRootNode();
    return tree instanceof ShadowRoot ? this.rendered().find(({ element }) => element === tree.host)?.id : undefined;
  }

  private rowElements(id: string): HTMLElement[] {
    const root = this.rendered().find((item) => item.id === id)?.element.shadowRoot;
    return [...(root?.querySelectorAll<HTMLElement>("[data-line]") ?? [])];
  }

  private rowElement({ id, side, line }: Omit<DiffPoint, "character">): HTMLElement | undefined {
    return this.rowElements(id).find((row) => rowPoint(row).line === line && rowPoint(row).side === side);
  }

  private drawn(column: DiffColumn): DrawnRow[] {
    return this.rendered().flatMap(({ id }) => {
      const rows = this.rows(id);
      const held = this.held.get(id);
      const item = this.item(id);
      if (!rows || (held && item && held.source !== sourceOf(item))) return [];
      const file = this.position(id);
      return this.rowElements(id).flatMap((element) => {
        const { side, line } = rowPoint(element);
        const row = isSide(column) && side !== column ? undefined : rows.rowOf(side, line);
        return row !== undefined && rows.has(row, column) ? [{ id, file, row, element }] : [];
      });
    });
  }

  /** The browser has every selected line of one file. */
  private isDrawn({ start, end, column }: DiffRange): boolean {
    if (this.gesture || start.id !== end.id || column === "removed") return false;
    const rows = this.rows(start.id)!;
    const isThere = (row: number) => !!this.rowElement(rows.point(start.id, row, column));
    const item = this.item(start.id);
    return isThere(start.row) && isThere(end.row) && this.held.get(start.id)?.source === (item && sourceOf(item));
  }

  private isEmpty({ start, end }: DiffRange): boolean {
    return start.id === end.id && start.row === end.row && start.character === end.character;
  }

  private range(): DiffRange | null {
    if (!this.ends) return null;
    const { anchor, focus } = this.ends;
    const forward = this.position(anchor.id) <= this.position(focus.id);
    const from = this.withLines(anchor, forward ? 1 : -1, this.position(focus.id));
    const to = this.withLines(focus, forward ? -1 : 1, this.position(anchor.id));
    if (!from || !to) return null;
    return resolveDiffRange(from, to, {
      layout: this.options.layout,
      order: (id) => this.position(id),
      rows: (id) => this.rows(id),
      removedOnly: !!this.options.editor,
    });
  }

  /** An end on a picture or a message takes the next line towards the other. */
  private withLines(point: DiffPoint, direction: 1 | -1, until: number): DiffPoint | null {
    if (this.rows(point.id) || this.item(point.id)?.collapsed) return point;
    for (let index = this.position(point.id) + direction; (until - index) * direction >= 0; index += direction) {
      const item = this.options.items[index];
      if (item && this.rows(item.id)?.count) return this.edgeOf(item.id, direction);
    }
    return null;
  }

  private position(id: string): number {
    this.positions ??= new Map(this.options.items.map((item, index) => [item.id, index]));
    return this.positions.get(id) ?? -1;
  }

  private span({ start, end }: DiffRange): string[] {
    return this.options.items.slice(this.position(start.id), this.position(end.id) + 1).map((item) => item.id);
  }

  private holdSpan(): void {
    const range = this.range();
    if (!range) return;
    const held = this.span(range).map((id) => [id, this.hold(id)] as const);
    this.held.clear();
    for (const [id, file] of held) this.held.set(id, file);
  }

  private hold(id: string): Held {
    const known = this.held.get(id);
    if (known) return known;
    const item = this.item(id);
    return { source: item && sourceOf(item), rows: item ? this.rowsOfItem(item) : null, loading: !!item && this.isLoading(item) };
  }

  private rows(id: string): DiffRows | null {
    return this.hold(id).rows;
  }

  private isLoading(item: Item): boolean {
    return !item.collapsed && item.type === "file" && this.options.shows?.(item.file) === "loading";
  }

  private rowsOfItem(item: Item): DiffRows | null {
    if (item.collapsed || (item.type === "file" && (this.options.shows?.(item.file) ?? "lines") !== "lines")) return null;
    return this.rowsOf(item.id, sourceOf(item));
  }

  private rowsOf(id: string, source: FileDiffMetadata | FileContents): DiffRows {
    const isDiff = "hunks" in source;
    const { diff, unfolded } = isDiff ? drawnDiff(this.instance(id), source) : { diff: source, unfolded: undefined };
    const { layout } = this.options;
    const key = `${layout}:${unfolded === true || JSON.stringify([...(unfolded ?? [])])}`;
    const hunks = isDiff && (diff as FileDiffMetadata).hunks;
    const cached = this.rowCache.get(diff);
    if (cached?.key === key && cached.hunks === hunks) return cached.rows;
    const rows = isDiff ? DiffRows.ofDiff(diff as FileDiffMetadata, layout, unfolded) : DiffRows.ofFile(source.contents);
    this.rowCache.set(diff, { key, hunks, rows });
    return rows;
  }
}

interface DrawnRow {
  id: string;
  file: number;
  row: number;
  element: HTMLElement;
}

function edgeRow(rows: DiffRows, column: DiffColumn, direction: 1 | -1): number | undefined {
  for (let row = direction === 1 ? 0 : rows.count - 1; row >= 0 && row < rows.count; row += direction)
    if (rows.has(row, column)) return row;
  return undefined;
}

function textBetween(text: string, { start, end }: EditorSelection): string {
  const lines = text.split(/(?<=\n)/).slice(start.line, end.line + 1);
  const last = end.line - start.line;
  if (lines[last] !== undefined) lines[last] = lines[last].slice(0, end.character);
  if (lines[0] !== undefined) lines[0] = lines[0].slice(start.character);
  return lines.join("");
}

const selections = new Set<DiffSelection>();

/** The selected lines of the diff drawn inside `root`. */
export function readDiffSelection(root: HTMLElement): SelectedDiffLines | null {
  for (const selection of selections) {
    const lines = selection.isIn(root) ? selection.lines() : null;
    if (lines) return lines;
  }
  return null;
}

/** Keeps a drawn-near-the-screen diff's text selection whole: what is copied
 *  and named is every selected line. Call the result after each redraw. */
export function useDiffSelection(options: DiffSelectionOptions & { scroller: HTMLElement | null }): () => void {
  const { active, scroller } = options;
  const [selection] = useState(() => new DiffSelection(options));
  // Every commit: the viewer has the new items by now, and an end may be gone.
  useLayoutEffect(() => selection.update(options));
  useEffect(() => (active && scroller ? selection.connect(scroller) : undefined), [selection, active, scroller]);
  return selection.redrawn;
}
