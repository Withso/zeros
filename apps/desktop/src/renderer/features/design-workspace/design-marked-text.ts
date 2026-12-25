// PURPOSE: A text with styled words, as one line of runs. Every run says which
// marks lie on it, outermost first, so typing, cutting and joining never have
// to take the file's elements apart.

import type { DesignRuntimeTreeNode } from "@zeros/protocol/design-runtime";

/** Elements that only style the words inside them. */
export const DESIGN_MARK_TAGS: ReadonlySet<string> = new Set([
  "a", "abbr", "b", "cite", "code", "del", "dfn", "em", "i", "ins", "kbd", "mark", "s", "samp", "small", "span", "strong", "sub",
  "sup", "time", "u", "var",
]);

/** Elements that are a text even when every word in them is styled. */
const TEXT_BLOCK_TAGS: ReadonlySet<string> = new Set([
  "blockquote", "caption", "dd", "dt", "figcaption", "h1", "h2", "h3", "h4", "h5", "h6", "label", "legend", "li", "p", "summary",
]);
const NO_TEXT_TAGS: ReadonlySet<string> = new Set(["body", "button", "input", "option", "pre", "select", "svg", "textarea"]);

export const DESIGN_MARKED_TEXT_MAX_LENGTH = 10_000;
export const DESIGN_MARKED_TEXT_MAX_MARKS = 64;

export interface DesignTextMark {
  /** The opening tag as the file has it. */
  open: string;
  /** The opening tag of a further piece: an id names one element only. */
  again: string;
  close: string;
  tag: string;
  /** Its attributes, written out: the ids, and all others but those of a link.
   * `style` is among them only where `css` is null. */
  ids: string;
  attributes: string;
  /** Set for every `a`. */
  link?: DesignTextLink;
  /** Its `style` attribute, or null when it says more than single values. */
  css: Readonly<Record<string, string>> | null;
  /** The file has it around a space alone. */
  blank?: boolean;
}

export interface DesignTextLink {
  /** Empty for one that leads nowhere. */
  address: string;
  /** What else only a link has, written out, such as where it opens. */
  attributes: string;
}

export interface DesignTextRun {
  text: string;
  /** The layers whose style lies on these words, outermost first. */
  marks: readonly string[];
}

export interface DesignMarkedText {
  runs: readonly DesignTextRun[];
  marks: Readonly<Record<string, DesignTextMark>>;
  /** What the layer's `white-space` keeps of a written text. */
  keeps: DesignTextKeeps;
}

export interface DesignTextKeeps { lines: boolean; spaces: boolean }

export function designTextKeeps(whiteSpace: string | undefined): DesignTextKeeps {
  const value = whiteSpace?.trim() ?? "";
  const spaces = value === "pre" || value === "pre-wrap" || value === "break-spaces";
  return { spaces, lines: spaces || value === "pre-line" };
}

const onlyMarks = (nodes: readonly DesignRuntimeTreeNode[]): boolean =>
  nodes.every((node) => !node.shadow && (node.tag === "br" || (DESIGN_MARK_TAGS.has(node.tag) && onlyMarks(node.children))));

/** Whether a layer reads as one text whose words carry styles of their own.
 * Its file decides later: this only says which layers are worth asking. */
export function isDesignMarkedText(node: DesignRuntimeTreeNode): boolean {
  return node.children.length > 0 && !node.shadow && !NO_TEXT_TAGS.has(node.tag) && !node.tag.includes("-") &&
    !/(?:flex|grid)$/.test(node.display ?? "") && onlyMarks(node.children) &&
    (TEXT_BLOCK_TAGS.has(node.tag) || Boolean(node.text?.trim()));
}

/** The text a layer is or belongs to, from the whole text down to a word. */
export function designMarkedTextAround(nodes: readonly DesignRuntimeTreeNode[], nodeId: string): string | null {
  const find = (level: readonly DesignRuntimeTreeNode[], text: string | null): string | null | undefined => {
    for (const node of level) {
      const around = text ?? (isDesignMarkedText(node) ? node.oid : null);
      if (node.oid === nodeId) return around;
      const found = find(node.children, around);
      if (found !== undefined) return found;
    }
    return undefined;
  };
  return find(nodes, null) ?? null;
}

const LINKS_OR_BUTTONS: ReadonlySet<string> = new Set(["a", "button"]);

/** A link can't stand inside another one, or on a button. */
export function designTextTakesLinks(nodes: readonly DesignRuntimeTreeNode[], nodeId: string): boolean {
  const find = (level: readonly DesignRuntimeTreeNode[], free: boolean): boolean | undefined => {
    for (const node of level) {
      const stays = free && !LINKS_OR_BUTTONS.has(node.tag);
      if (node.oid === nodeId) return stays;
      const found = find(node.children, stays);
      if (found !== undefined) return found;
    }
    return undefined;
  };
  return find(nodes, true) ?? false;
}

const sameMarks = (left: readonly string[], right: readonly string[]) =>
  left.length === right.length && left.every((mark, index) => mark === right[index]);

export function joinDesignTextRuns(runs: readonly DesignTextRun[]): DesignTextRun[] {
  const joined: DesignTextRun[] = [];
  for (const run of runs) {
    if (!run.text) continue;
    const last = joined.at(-1);
    if (last && sameMarks(last.marks, run.marks)) joined[joined.length - 1] = { ...last, text: last.text + run.text };
    else joined.push(run);
  }
  return joined;
}

export const sameDesignTextRuns = (left: readonly DesignTextRun[], right: readonly DesignTextRun[]): boolean =>
  left.length === right.length && left.every((run, index) => run.text === right[index]!.text && sameMarks(run.marks, right[index]!.marks));

/** Puts plain words in place of some letters. As when typing, they look like
 * the letter before them. */
export function replaceDesignTextRuns(runs: readonly DesignTextRun[], start: number, end: number, text: string): DesignTextRun[] {
  const before: DesignTextRun[] = [], after: DesignTextRun[] = [];
  let at = 0;
  for (const run of runs) {
    before.push({ ...run, text: run.text.slice(0, Math.max(0, start - at)) });
    after.push({ ...run, text: run.text.slice(Math.max(0, end - at)) });
    at += run.text.length;
  }
  const marks = (joinDesignTextRuns(before).at(-1) ?? runs.find((run) => run.text))?.marks ?? [];
  return joinDesignTextRuns([...before, { text, marks }, ...after]);
}

export const designRunsText = (runs: readonly DesignTextRun[]): string => runs.map((run) => run.text).join("");

/** What a browser shows of a text written over several lines of a file. */
export function foldDesignTextRuns(runs: readonly DesignTextRun[], keeps: DesignTextKeeps): DesignTextRun[] {
  if (keeps.spaces) return joinDesignTextRuns(runs);
  const folded: DesignTextRun[] = [];
  let waiting: readonly string[] | null = null, lineStart = true;
  for (const { text, marks } of runs) {
    for (const part of text.split(/([ \t\f\r]+|\n)/)) {
      if (!part) continue;
      if (part === "\n") {
        waiting = null;
        lineStart = true;
        folded.push({ text: "\n", marks });
      } else if (/^[ \t\f\r]/.test(part)) {
        if (!lineStart) waiting ??= marks;
      } else {
        if (waiting) folded.push({ text: " ", marks: waiting });
        waiting = null;
        lineStart = false;
        folded.push({ text: part, marks });
      }
    }
  }
  return joinDesignTextRuns(folded);
}

export const designHtmlAttribute = (name: string, value: string): string =>
  ` ${name}="${value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;")}"`;

function escaped(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Of several spaces in a row a browser shows the first only. */
function keptSpaces(text: string, { spaces }: DesignTextKeeps, before = "\n"): string {
  if (spaces) return text;
  let written = "";
  for (const letter of text) {
    const last = written.at(-1) ?? before;
    written += letter === " " && (last === " " || last === "\n") ? "\u00a0" : letter;
  }
  return written;
}

/** The letters alone. With a line break in them the layer keeps its spaces. */
export function designMarkedTextLetters(runs: readonly DesignTextRun[], keeps: DesignTextKeeps): string {
  const text = designRunsText(runs);
  return !keeps.lines && text.includes("\n") ? text : keptSpaces(text, keeps);
}

/** The marks that still have a letter. One whose words were deleted would lie
 * unseen on the space beside them. */
function withoutEmptyMarks(runs: readonly DesignTextRun[], marks: DesignMarkedText["marks"]): DesignTextRun[] {
  const used = new Set(runs.flatMap((run) => run.text.trim() ? run.marks : run.marks.filter((mark) => marks[mark]!.blank)));
  return joinDesignTextRuns(runs.map((run) => run.marks.every((mark) => used.has(mark)) ? run : { ...run, marks: run.marks.filter((mark) => used.has(mark)) }));
}

/** The inside of the layer, as its file gets it. */
export function designMarkedTextHtml({ runs, marks, keeps }: Pick<DesignMarkedText, "runs" | "marks" | "keeps">): string {
  const open: string[] = [], opened = new Set<string>();
  let html = "", before = "\n";
  const closeTo = (depth: number) => {
    while (open.length > depth) html += marks[open.pop()!]!.close;
  };
  for (const run of withoutEmptyMarks(runs, marks)) {
    let shared = 0;
    while (shared < open.length && open[shared] === run.marks[shared]) shared++;
    closeTo(shared);
    for (const mark of run.marks.slice(shared)) {
      html += opened.has(mark) ? marks[mark]!.again : marks[mark]!.open;
      opened.add(mark);
      open.push(mark);
    }
    const written = keptSpaces(run.text, keeps, before);
    before = written.at(-1) ?? before;
    html += keeps.lines ? escaped(written) : escaped(written).replace(/\n/g, "<br>");
  }
  closeTo(0);
  return html;
}
