import { useEffect, useLayoutEffect, useMemo, useState, type RefObject } from "react";
import { getSingularPatch, type CodeViewItem, type CodeViewScrollTarget, type FileContents, type FileDiffMetadata } from "@pierre/diffs";
import type { EditorSelection, EditorViewState, Position } from "@pierre/diffs/edit";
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

interface DiffEditor {
  getText(): string;
  getViewState(): EditorViewState;
  setViewState(state: EditorViewState): void;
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
  editor?: () => DiffEditor | undefined;
}

/** The lines one file's selection covers, and where its first line is drawn. */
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
const sourceOf = (item: Item) => (item.type === "diff" ? item.fileDiff : item.file);
const rowPoint = (row: HTMLElement) => ({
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

/** How many of a row's letters are before a point, wrapped lines included. */
function letterUnder(row: HTMLElement, x: number, y: number): number {
  const letter = new Range();
  let from = 0;
  let to = (row.textContent ?? "").replace(/\n$/, "").length;
  while (from < to) {
    const middle = (from + to) >> 1;
    const [start, end] = [boundaryIn(row, middle), boundaryIn(row, middle + 1)];
    letter.setStart(start.node, start.offset);
    letter.setEnd(end.node, end.offset);
    const rect = letter.getBoundingClientRect();
    if (rect.bottom < y || (rect.top <= y && (rect.left + rect.right) / 2 < x)) from = middle + 1;
    else to = middle;
  }
  return from;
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
function drawnDiff(instance: unknown, diff: FileDiffMetadata): { diff: FileDiffMetadata; unfolded: UnfoldedLines } {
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
  private copies = 0;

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
      const first = start.line + (textBetween(this.options.editor!()!.getText(), text).startsWith("\n") ? 2 : 1);
      const last = Math.max(first, end.character ? end.line + 1 : end.line);
      return { start: first, end: last, removed: false, rect: () => this.rectOf("additions", start.line + 1, start.character) };
    }
    const range = this.range();
    const rows = range && range.start.id === range.end.id ? this.rows(range.start.id) : null;
    const lines = range && rows && selectedDiffLines(range, rows);
    if (!lines) return null;
    const { side, line } = rows.point(range.start.id, range.start.row, range.column);
    return { ...lines, rect: () => this.rectOf(side, line, range.start.character) };
  }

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
    this.gesture.text = { anchor, lost: !!previous && !!anchor && !this.rowElement("additions", anchor.line + 1) };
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
    if (this.rowElement(side, line, id)) return;
    // The browser extends from the drawn part's edge, so draw the real end.
    const view = this.options.view.current?.getInstance();
    view?.scrollTo({ type: "line", id, lineNumber: line, side, align: "nearest", behavior: "instant" });
    view?.render(true);
    this.redraw();
  };

  private readonly onCopy = (event: ClipboardEvent): void => {
    // Any newer copy owns the clipboard, also one of a field.
    const copy = ++this.copies;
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
    void Promise.all(files.map(async ({ id, rows, loading }) => {
      if (!loading) return { id, rows };
      const source = await this.options.load?.(id);
      return { id, rows: source ? this.rowsOf(id, source) : null };
    }))
      .then((loaded) => {
        if (copy === this.copies) return navigator.clipboard.writeText(selectedDiffText(range, loaded));
      })
      .catch((error: unknown) => {
        if (copy === this.copies) this.options.onCopyFailed?.(error);
      });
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
    const [first, last] = [range.start, range.end].map(({ id, row, character }, index) => {
      const own = index === (range.backward ? 1 : 0) ? this.ends!.anchor : this.ends!.focus;
      return this.rows(own.id) ? own : this.rows(id)!.point(id, row, range.column, character);
    });
    this.ends = range.backward ? { anchor: last, focus: first } : { anchor: first, focus: last };
    this.holdSpan();
    this.place();
  }

  /** Finds the selection again after the list or a file changed. */
  private follow(): void {
    const range = this.range();
    const { ends } = this;
    if (!range || !ends) return this.end();
    const ids = [...this.held.keys()];
    const files = this.options.items;
    const at = this.position(range.start.id);
    let { row: first } = range.start;
    let { row: last } = range.end;
    for (const [index, id] of ids.entries()) {
      if (files[at + index]?.id !== id) return this.end();
      const item = this.item(id) ?? files[at + index];
      const held = this.held.get(id)!;
      const isFirst = index === 0;
      const isLast = index === ids.length - 1;
      if (item.collapsed) {
        if (isFirst || isLast) return this.end();
        this.held.set(id, { source: sourceOf(item), rows: null, loading: false });
        continue;
      }
      if (held.source === sourceOf(item)) {
        if (!held.rows) held.rows = this.rowsOfItem(item);
        continue;
      }
      // Being read again: until then the selection is what was there.
      if (this.isLoading(item)) {
        if (!held.rows) this.held.set(id, { source: sourceOf(item), rows: null, loading: true });
        continue;
      }
      const rows = this.rowsOfItem(item);
      if (held.rows) {
        const old = held.rows;
        const moved = rows && moveSelectedRows(old, rows, range.column, isFirst ? first : 0, isLast ? last : old.count - 1);
        if (!moved || (!isLast && moved.to !== edgeRow(rows, range.column, -1)) || (!isFirst && moved.from !== edgeRow(rows, range.column, 1)))
          return this.end();
        if (isFirst) first = moved.from;
        if (isLast) last = moved.to;
      }
      this.held.set(id, { source: sourceOf(item), rows, loading: false });
    }
    const point = (id: string, row: number, character: number) =>
      this.held.get(id)!.rows!.point(id, row, range.column, character);
    const start = point(range.start.id, first, range.start.character);
    const end = point(range.end.id, last, range.end.character);
    this.ends = range.backward ? { anchor: end, focus: start } : { anchor: start, focus: end };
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
    let above: Drawn | undefined;
    let first: Drawn | undefined;
    let last: Drawn | undefined;
    let below: Drawn | undefined;
    const start = { file: this.position(range.start.id), row: range.start.row };
    const end = { file: this.position(range.end.id), row: range.end.row };
    for (const row of this.drawn(range.column)) {
      if ((row.file - start.file || row.row - start.row) < 0) above = row;
      else if ((row.file - end.file || row.row - end.row) > 0) below ??= row;
      else {
        first ??= row;
        last = row;
      }
    }
    // Off screen, a caret stands at the edge the selection is behind.
    const from = first ?? below ?? above;
    const to = last ?? from;
    this.parked = null;
    if (!from || !to) {
      this.parked = this.native()?.anchor ?? null;
      return;
    }
    const length = (row: Drawn) => this.rows(row.id)!.text(row.row, range.column).length;
    const isStart = !!first && from.file === start.file && from.row === start.row;
    const isEnd = !!last && to.file === end.file && to.row === end.row;
    const fromAt = isStart ? Math.min(range.start.character, length(from)) : first || below ? 0 : length(from);
    const toAt = isEnd ? Math.min(range.end.character, length(to)) : last ? length(to) : fromAt;
    const points = [{ id: from.id, ...rowPoint(from.element), character: fromAt }, { id: to.id, ...rowPoint(to.element), character: toAt }];
    const [anchor, focus] = range.backward ? points.reverse() : points;
    this.placed = { anchor, focus };
    if (!this.gesture) this.mark(range.start.id !== range.end.id && (range.column === "additions" || range.column === "deletions") ? range.column : null);
    const native = this.native();
    if (native && samePoint(this.pointAt(native.anchor), anchor) && samePoint(this.pointAt(native.focus), focus)) return;
    const boundaries = [boundaryIn(from.element, fromAt), boundaryIn(to.element, toAt)];
    const [base, extent] = range.backward ? boundaries.reverse() : boundaries;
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
    const { start, end } = this.steered;
    if (now && now.start.line === start.line && now.start.character === start.character &&
      now.end.line === end.line && now.end.character === end.character) return;
    editor.setViewState({ ...state, selections: [this.steered] });
  };

  private editorSelection(): EditorSelection | null {
    const editor = this.options.editor?.();
    if (!editor || this.ends) return null;
    if (!this.rendered().some(({ element }) => element.shadowRoot?.activeElement?.matches("[data-content]"))) return null;
    const selection = editor.getViewState().selections?.at(-1);
    if (!selection || (selection.start.line === selection.end.line && selection.start.character === selection.end.character)) return null;
    return selection;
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

  /** The letter under the pointer, or the nearest one while it is outside.
   *  Measured, as the viewer takes no pointer events right after a scroll. */
  private pointUnder(x: number, y: number): DiffPoint | null {
    const { scroller } = this;
    if (!scroller) return null;
    const bounds = scroller.getBoundingClientRect();
    const top = Math.min(Math.max(y, bounds.top + 1), bounds.bottom - 2);
    let height = top;
    let nearest: { row: HTMLElement; id: string; distance: number } | undefined;
    const rendered = this.rendered();
    for (const { element } of rendered) {
      // A file's name covers the lines that scrolled under it.
      const name = element.querySelector(":scope > [slot^='header']")?.getBoundingClientRect();
      if (name && name.top <= height && height <= name.bottom) height = name.bottom + 1;
    }
    for (const { id, element } of rendered) {
      let rows = this.rowElements(id);
      if (this.options.layout === "split") {
        const { left, width } = element.getBoundingClientRect();
        const side = x < left + width / 2 ? "deletions" : "additions";
        const column = rows.filter((row) => rowPoint(row).side === side);
        if (column.length) rows = column;
      }
      for (const row of rows) {
        const rect = row.getBoundingClientRect();
        const distance = Math.max(rect.top - height, height - rect.bottom, 0);
        if (!nearest || distance < nearest.distance) nearest = { row, id, distance };
      }
    }
    return nearest ? { id: nearest.id, ...rowPoint(nearest.row), character: letterUnder(nearest.row, x, top) } : null;
  }

  private rectOf(side: DiffPoint["side"], line: number, character: number): DOMRect | null {
    const row = this.rowElement(side, line);
    if (!row) return null;
    const from = boundaryIn(row, character);
    const range = new Range();
    range.setStart(from.node, from.offset);
    range.setEnd(row, row.childNodes.length);
    const rect = range.getClientRects()[0] ?? row.getBoundingClientRect();
    return rect.height > 0 ? rect : null;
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

  private rowElement(side: DiffPoint["side"], line: number, id?: string): HTMLElement | null {
    for (const item of this.rendered()) {
      if (id !== undefined && item.id !== id) continue;
      for (const row of item.element.shadowRoot?.querySelectorAll<HTMLElement>(`[data-line="${line}"]`) ?? [])
        if (rowPoint(row).side === side) return row;
    }
    return null;
  }

  private *drawn(column: DiffColumn): Generator<Drawn> {
    for (const { id, element } of this.rendered()) {
      const rows = this.rows(id);
      const held = this.held.get(id);
      const item = this.item(id);
      if (!rows || (held && item && held.source !== sourceOf(item))) continue;
      const file = this.position(id);
      for (const line of element.shadowRoot?.querySelectorAll<HTMLElement>("[data-line]") ?? []) {
        const point = rowPoint(line);
        if ((column === "additions" || column === "deletions") && point.side !== column) continue;
        const row = rows.rowOf(point.side, point.line);
        if (row !== undefined && rows.has(row, column)) yield { id, file, row, element: line };
      }
    }
  }

  /** The browser has every selected line of one file. */
  private isDrawn({ start, end, column }: DiffRange): boolean {
    if (this.gesture || start.id !== end.id || column === "removed") return false;
    const rows = this.rows(start.id)!;
    const isThere = (row: number) => {
      const { side, line } = rows.point(start.id, row, column);
      return !!this.rowElement(side, line, start.id);
    };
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
    const ids = this.span(range);
    const held = new Map(ids.map((id) => [id, this.held.get(id) ?? this.hold(id)]));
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

interface Drawn {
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

const NO_LINES = { hunks: [], additionLines: [], deletionLines: [], isPartial: true } as unknown as FileDiffMetadata;

/** The same for Review's cards. They draw all of their lines, but the browser
 *  copies those of the first file only. `cards` goes on the element around
 *  them, each marked with its `data-diff-file`. */
export function useStackedDiffSelection(
  active: boolean,
  files: readonly { path: string; patch: string }[],
  collapsed: ReadonlySet<string>,
): { cards: (element: HTMLElement | null) => void; redrawn: () => void } {
  const [scroller, setScroller] = useState<HTMLElement | null>(null);
  const items = useMemo(
    () => files.filter((file) => file.patch).map((file): Item => {
      let diff: FileDiffMetadata | undefined;
      return {
        id: file.path,
        type: "diff",
        collapsed: collapsed.has(file.path),
        // Read once it is selected: a list can hold a hundred files.
        get fileDiff() {
          try {
            return (diff ??= getSingularPatch(file.patch));
          } catch {
            return (diff = NO_LINES);
          }
        },
      };
    }),
    [files, collapsed],
  );
  const view = useMemo(() => ({
    current: {
      getInstance: () => ({
        getItem: (id: string) => items.find((item) => item.id === id),
        getRenderedItems: () =>
          [...(scroller?.querySelectorAll<HTMLElement>("[data-diff-file]") ?? [])].flatMap((card) => {
            const element = card.querySelector<HTMLElement>("diffs-container");
            return element ? [{ id: card.dataset.diffFile!, element, instance: undefined }] : [];
          }),
        scrollTo: () => {},
        render: () => {},
      }),
    },
  }), [items, scroller]);
  const redrawn = useDiffSelection({ active, view, items, layout: "unified", scroller });
  return { cards: setScroller, redrawn };
}
