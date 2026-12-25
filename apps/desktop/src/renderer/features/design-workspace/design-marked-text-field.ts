// PURPOSE: A text with styled words in an editable field: how it is painted
// there, how it is read back after the browser changed it, its undo, and which
// of its words are marked.

import {
  DESIGN_MARKED_TEXT_MAX_LENGTH, designRunsText, joinDesignTextRuns, replaceDesignTextRuns, sameDesignTextRuns, type DesignTextRun,
} from "./design-marked-text";
import { designLinkEndsAt, designWordLink, leaveDesignLink, linkDesignWords, type DesignLinkLook, type DesignWordLink } from "./design-word-links";
import {
  designWordLook, designWordToggle, styleDesignWords, type DesignMarkStyles, type DesignStyledText, type DesignWordBase, type DesignWordChange,
  type DesignWordLook, type DesignWordProperty,
} from "./design-word-styles";

const MARK = "data-design-mark";
const SAME_STEP_MS = 1_000;
/** What comes after a link and isn't part of it. */
const AFTER_LINK = /^[\s.,;:!?)\]}"”»…]/;
/** Marked words stay so while the keyboard is in their card. */
const MARKED_WORDS = "zeros-design-words";

/** A place in the text, counted in letters. */
export interface DesignTextRange { start: number; end: number }

function paintRuns(field: HTMLElement, runs: readonly DesignTextRun[], styles: DesignMarkStyles): void {
  const open: Array<{ mark: string; element: HTMLElement }> = [], content = document.createDocumentFragment();
  for (const run of runs) {
    let shared = 0;
    while (shared < open.length && open[shared]!.mark === run.marks[shared]) shared++;
    open.length = shared;
    for (const mark of run.marks.slice(shared)) {
      const element = document.createElement("span");
      element.setAttribute(MARK, mark);
      Object.assign(element.style, styles[mark]);
      (open.at(-1)?.element ?? content).append(element);
      open.push({ mark, element });
    }
    (open.at(-1)?.element ?? content).append(document.createTextNode(run.text));
  }
  // See `piecesOf`: an empty last line needs one more to be seen.
  if (runs.at(-1)?.text.endsWith("\n")) content.append(document.createElement("br"));
  field.replaceChildren(content);
}

/** Every letter of the field in order, with the node that holds it. */
function piecesOf(field: HTMLElement): Array<{ node: Text | HTMLBRElement; text: string; marks: string[] }> {
  const pieces: Array<{ node: Text | HTMLBRElement; text: string; marks: string[] }> = [];
  const visit = (parent: Node, marks: string[]) => {
    for (const node of parent.childNodes) {
      if (node instanceof Text) pieces.push({ node, text: node.data.replace(/\r\n?/g, "\n"), marks });
      else if (node instanceof HTMLBRElement) pieces.push({ node, text: "\n", marks });
      else if (node instanceof HTMLElement) {
        const mark = node.getAttribute(MARK);
        visit(node, mark && !marks.includes(mark) ? [...marks, mark] : marks);
      }
    }
  };
  visit(field, []);
  // The line break a field ends in shows no line: it only holds the one before open.
  const last = pieces.filter(({ text }) => text).at(-1);
  if (last?.text.endsWith("\n")) last.text = last.text.slice(0, -1);
  return pieces;
}

const readRuns = (field: HTMLElement): DesignTextRun[] => joinDesignTextRuns(piecesOf(field).map(({ text, marks }) => ({ text, marks })));

function rangeOf(field: HTMLElement): DesignTextRange | null {
  const selection = window.getSelection();
  if (!selection?.rangeCount) return null;
  const range = selection.getRangeAt(0);
  if (!field.contains(range.commonAncestorContainer)) return null;
  const pieces = piecesOf(field);
  const lettersBefore = (container: Node, offset: number): number => {
    let letters = 0;
    const place = document.createRange();
    place.setStart(container, offset);
    for (const piece of pieces) {
      if (piece.node === container) return letters + Math.min(offset, piece.text.length);
      if (place.comparePoint(piece.node, 0) > 0) return letters;
      letters += piece.text.length;
    }
    return letters;
  };
  return { start: lettersBefore(range.startContainer, range.startOffset), end: lettersBefore(range.endContainer, range.endOffset) };
}

function domRange(field: HTMLElement, { start, end }: DesignTextRange): Range {
  const pieces = piecesOf(field), range = document.createRange();
  const place = (at: number, set: (node: Node, offset: number) => void) => {
    let letters = 0;
    for (const { node, text } of pieces) {
      if (node instanceof Text && at <= letters + text.length) return set(node, at - letters);
      letters += text.length;
    }
    set(field, field.childNodes.length);
  };
  place(start, (node, offset) => range.setStart(node, offset));
  place(end, (node, offset) => range.setEnd(node, offset));
  return range;
}

interface State extends DesignStyledText { range: DesignTextRange }

/** The words marked in a field, for the card that styles them. */
export interface DesignMarkedWords {
  words: string;
  look: Readonly<Record<DesignWordProperty, DesignWordLook>>;
  link: DesignWordLink;
}

interface DesignMarkedTextFieldInput {
  text: DesignStyledText;
  base: DesignWordBase;
  /** The text itself, painted with what changed on all of it. */
  paintText(layer: DesignStyledText["layer"]): void;
  /** The content is another one, also while a value is only tried. */
  onContent(): void;
}

/** Owns the words of one field while they are edited. The browser types, cuts
 * and joins; what it leaves is read back as runs, so no element it makes on
 * the way can reach the file. Undo is its own, because the browser forgets
 * its steps as soon as a script changes the field. */
export class DesignMarkedTextField {
  private readonly past: State[] = [];
  private readonly future: State[] = [];
  private current: State;
  /** A value that is tried, such as one under the hand. */
  private tried: DesignStyledText | null = null;
  private step: { kind: string; at: number } | null = null;
  /** Looks for the next letters, chosen while nothing was marked. */
  private next: { at: number; changes: DesignWordChange[] } | null = null;
  /** The same, while the first of them are still composed. */
  private composing: { at: number; changes: DesignWordChange[] } | null = null;
  private marking = false;
  private marked: DesignMarkedWords | null = null;
  private readonly listeners = new Set<() => void>();
  private readonly stop = new AbortController();

  constructor(readonly element: HTMLElement, private readonly input: DesignMarkedTextFieldInput) {
    const end = designRunsText(input.text.runs).length;
    this.current = { ...input.text, range: { start: end, end } };
    this.paint();
    const { signal } = this.stop;
    document.addEventListener("selectionchange", () => this.moved(), { signal });
    element.addEventListener("focus", () => {
      // A press sets its own place; the keyboard comes back to the same words.
      if (!this.marking) this.select();
      this.paintMarked();
    }, { signal });
    element.addEventListener("blur", () => this.paintMarked(), { signal });
    element.addEventListener("pointerdown", () => { this.marking = true; this.tell(); }, { signal });
    for (const end of ["pointerup", "pointercancel"]) window.addEventListener(end, () => {
      if (!this.marking) return;
      this.marking = false;
      this.tell();
    }, { signal });
  }

  dispose(): void {
    this.stop.abort();
    CSS.highlights?.delete(MARKED_WORDS);
  }

  /** What it holds now. */
  get text(): DesignStyledText { return this.tried ?? this.current; }

  /** The words marked with a hand that let go, or by keys. */
  readonly words = (): DesignMarkedWords | null => this.marked;
  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  /** The words before a change, for the place undo returns to. */
  aboutToChange(composing = false): void {
    const range = rangeOf(this.element);
    if (!range) return;
    // What is marked first and then replaced is a step of its own. A word
    // that is being composed marks its own letters.
    if (range.start !== range.end && !composing) this.step = null;
    this.current = { ...this.current, range };
  }

  /** Takes over what the browser made of the field. */
  changed(kind: string, now = performance.now()): void {
    const runs = readRuns(this.element), range = rangeOf(this.element) ?? this.current.range;
    if (designRunsText(runs).length > DESIGN_MARKED_TEXT_MAX_LENGTH) {
      this.paint();
      return;
    }
    if (sameDesignTextRuns(runs, this.current.runs)) return;
    this.next = null;
    // One undo takes back what was typed in one go, not letter by letter.
    if (this.step?.kind !== kind || now - this.step.at > SAME_STEP_MS) this.past.push(this.current);
    this.step = { kind, at: now };
    this.future.length = 0;
    this.current = { ...this.current, runs, range };
    this.input.onContent();
    this.tell();
  }

  /** Puts plain words in place of what is marked, as many as there is room for. */
  insert(words: string): void {
    const { start, end } = rangeOf(this.element) ?? this.current.range;
    const text = words.slice(0, Math.max(0, DESIGN_MARKED_TEXT_MAX_LENGTH - designRunsText(this.current.runs).length + end - start));
    if (text && this.insertStyled(text)) {
      this.step = null;
      return;
    }
    const runs = replaceDesignTextRuns(this.current.runs, start, end, text);
    if (sameDesignTextRuns(runs, this.current.runs)) return;
    this.take({ ...this.current, runs, range: { start: start + text.length, end: start + text.length } }, { ...this.current, range: { start, end } });
  }

  /** Letters that don't get the marks of the one before them: the first after
   * a look was chosen, and those after a link. False when they do. */
  insertStyled(text: string): boolean {
    this.moved();
    const { start, end } = this.current.range, chosen = this.next?.at === start ? this.next.changes : [];
    // What stands in place of words after a link is no part of it either.
    const leaves = (start !== end || AFTER_LINK.test(text)) && designLinkEndsAt(this.current, start);
    if (!leaves && (start !== end || !chosen.length)) return false;
    const before = this.current, at = { start, end: start + text.length };
    const typed = { ...before, runs: replaceDesignTextRuns(before.runs, start, end, text) };
    this.take({ ...this.withLooks(leaves ? leaveDesignLink(typed, at) : typed, at, chosen), range: { start: at.end, end: at.end } }, before);
    // The letters that follow belong to the same step.
    this.step = { kind: "insertText", at: performance.now() };
    return true;
  }

  /** Letters are being composed: the field is the browser's until they are done. */
  compose(): void {
    this.moved();
    this.composing = this.next;
  }

  composed(): void {
    const next = this.composing;
    this.composing = null;
    this.changed("insertCompositionText");
    const { range } = this.current;
    if (next && range.end > next.at) this.show({ ...this.withLooks(this.current, { start: next.at, end: range.end }, next.changes), range });
  }

  private withLooks(text: DesignStyledText, at: DesignTextRange, changes: readonly DesignWordChange[]): DesignStyledText {
    return changes.reduce((made, change) => styleDesignWords(made, this.input.base, at, change), text);
  }

  /** Gives the marked words a look, or only tries it on them. */
  style(change: DesignWordChange, only?: "try"): void {
    const styled = styleDesignWords(this.current, this.input.base, this.current.range, change);
    if (only) {
      this.tried = styled;
      this.paint();
      this.input.onContent();
    } else if (styled === this.current || designSameContent(styled, this.current)) this.leaveAsIs();
    else this.take({ ...styled, range: this.current.range }, this.current);
  }

  /** Lets the marked words lead to an address, or nowhere when it is empty. */
  link(address: string, look: DesignLinkLook): void {
    this.leaveAsIs();
    const linked = linkDesignWords(this.current, this.current.range, address, look);
    if (linked !== this.current) this.take({ ...linked, range: this.current.range }, this.current);
  }

  /** Ends a try without taking it. */
  leaveAsIs(): void {
    if (!this.tried) return;
    this.tried = null;
    this.paint();
    this.input.onContent();
  }

  /** ⌘B and its like: for the marked words, or for the next letters. */
  toggle(property: "font-weight" | "font-style" | "text-decoration"): void {
    this.moved();
    const { start, end } = this.current.range;
    if (start !== end) return this.style(designWordToggle(this.look(this.current.range), property));
    const chosen = this.next?.at === start ? this.next.changes : [];
    const changes = chosen.some((change) => change.property === property) ? chosen.filter((change) => change.property !== property)
      : [...chosen, designWordToggle(this.look({ start: Math.max(0, start - 1), end: start || 1 }), property)];
    this.next = changes.length ? { at: start, changes } : null;
  }

  undo(): void { this.go(this.past, this.future); }
  redo(): void { this.go(this.future, this.past); }

  /** Back to the text, with the same words marked. */
  focus(): void { this.element.focus({ preventScroll: true }); }

  private look(range: DesignTextRange) { return designWordLook(this.current, this.input.base, range); }

  private take(state: State, before: State): void {
    this.past.push(before);
    this.future.length = 0;
    this.step = null;
    this.show(state);
  }

  private go(from: State[], to: State[]): void {
    const next = from.pop();
    if (!next) return this.leaveAsIs();
    to.push(this.current);
    this.step = null;
    this.show(next);
  }

  private show(state: State): void {
    this.tried = null;
    this.next = null;
    this.current = state;
    this.paint();
    this.input.onContent();
    this.tell();
  }

  private paint(): void {
    const { runs, styles, layer } = this.text;
    this.input.paintText(layer);
    paintRuns(this.element, runs, styles);
    if (document.activeElement === this.element) this.select();
    this.paintMarked();
  }

  private select(): void {
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(domRange(this.element, this.current.range));
  }

  /** The browser marks words only where the keyboard is. */
  private paintMarked(): void {
    const { start, end } = this.current.range;
    if (start === end || document.activeElement === this.element) CSS.highlights?.delete(MARKED_WORDS);
    else CSS.highlights?.set(MARKED_WORDS, new Highlight(domRange(this.element, { start, end })));
  }

  /** The browser tells of a new place a moment later than the keys arrive. */
  private moved(): void {
    if (document.activeElement !== this.element) return;
    const range = rangeOf(this.element), { start, end } = this.current.range;
    if (!range || range.start === start && range.end === end) return;
    if (this.next && this.next.at !== range.start) this.next = null;
    this.current = { ...this.current, range };
    this.tell();
  }

  private tell(): void {
    const { start, end } = this.current.range, words = designRunsText(this.current.runs).slice(start, end);
    const marked = this.marking || !words.trim() ? null : {
      words, look: this.look({ start, end }), link: designWordLink(this.current, { start, end }),
    };
    if (!marked && !this.marked) return;
    this.marked = marked;
    for (const listener of [...this.listeners]) listener();
  }
}

const designSameContent = (left: DesignStyledText, right: DesignStyledText): boolean =>
  sameDesignTextRuns(left.runs, right.runs) && JSON.stringify(left.layer) === JSON.stringify(right.layer);
