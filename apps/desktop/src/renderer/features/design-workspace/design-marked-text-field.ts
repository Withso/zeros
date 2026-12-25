// PURPOSE: A text with styled words in an editable field: how it is painted
// there, how it is read back after the browser changed it, and its undo.

import type { CSSProperties } from "react";
import {
  DESIGN_MARKED_TEXT_MAX_LENGTH, designRunsText, joinDesignTextRuns, replaceDesignTextRuns, sameDesignTextRuns, type DesignTextRun,
} from "./design-marked-text";

const MARK = "data-design-mark";
const SAME_STEP_MS = 1_000;

export type DesignMarkStyles = Readonly<Record<string, CSSProperties>>;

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

function select(field: HTMLElement, { start, end }: DesignTextRange): void {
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
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}

interface State { runs: readonly DesignTextRun[]; range: DesignTextRange }

/** Owns the words of one field while they are edited. The browser types, cuts
 * and joins; what it leaves is read back as runs, so no element it makes on
 * the way can reach the file. Undo is its own, because the browser forgets
 * its steps as soon as a script changes the field. */
export class DesignMarkedTextField {
  private readonly past: State[] = [];
  private readonly future: State[] = [];
  private current: State;
  private step: { kind: string; at: number } | null = null;

  constructor(private readonly field: HTMLElement, runs: readonly DesignTextRun[], private readonly styles: DesignMarkStyles) {
    const end = designRunsText(runs).length;
    this.current = { runs, range: { start: end, end } };
    this.show(this.current);
  }

  get runs(): readonly DesignTextRun[] { return this.current.runs; }

  /** The words before a change, for the place undo returns to. */
  aboutToChange(composing = false): void {
    const range = rangeOf(this.field);
    if (!range) return;
    // What is marked first and then replaced is a step of its own. A word
    // that is being composed marks its own letters.
    if (range.start !== range.end && !composing) this.step = null;
    this.current = { ...this.current, range };
  }

  /** Takes over what the browser made of the field. */
  changed(kind: string, now = performance.now()): void {
    const runs = readRuns(this.field), range = rangeOf(this.field) ?? this.current.range;
    if (designRunsText(runs).length > DESIGN_MARKED_TEXT_MAX_LENGTH) {
      this.show(this.current);
      return;
    }
    if (sameDesignTextRuns(runs, this.current.runs)) return;
    // One undo takes back what was typed in one go, not letter by letter.
    if (this.step?.kind !== kind || now - this.step.at > SAME_STEP_MS) this.past.push(this.current);
    this.step = { kind, at: now };
    this.future.length = 0;
    this.current = { runs, range };
  }

  /** Puts plain words in place of what is marked, as many as there is room for. */
  insert(words: string): void {
    const { start, end } = rangeOf(this.field) ?? this.current.range;
    const text = words.slice(0, Math.max(0, DESIGN_MARKED_TEXT_MAX_LENGTH - designRunsText(this.current.runs).length + end - start));
    const runs = replaceDesignTextRuns(this.current.runs, start, end, text);
    if (sameDesignTextRuns(runs, this.current.runs)) return;
    this.past.push({ ...this.current, range: { start, end } });
    this.step = null;
    this.future.length = 0;
    this.current = { runs, range: { start: start + text.length, end: start + text.length } };
    this.show(this.current);
  }

  undo(): void { this.go(this.past, this.future); }
  redo(): void { this.go(this.future, this.past); }

  private go(from: State[], to: State[]): void {
    const next = from.pop();
    if (!next) return;
    to.push(this.current);
    this.step = null;
    this.current = next;
    this.show(next);
  }

  private show({ runs, range }: State): void {
    paintRuns(this.field, runs, this.styles);
    select(this.field, range);
  }
}
