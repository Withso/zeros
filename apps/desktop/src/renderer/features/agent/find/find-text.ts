// The words find in chat searches. A message that is only data and its row in
// the page are read the same way, so match N in one is match N in the other.

import { FIND_QUERY_LIMIT } from "@/renderer/shared/ui/find-bar";
import type { FindPartName } from "./find-folds";

/** Stands between two blocks. No query matches it, so a phrase is never found
 * across two paragraphs, table cells or parts of a step. */
export const FIND_BREAK = "\u0000";

export const joinFindText = (parts: readonly (string | null | undefined | false)[]): string =>
  parts.filter(Boolean).join(FIND_BREAK);

/** A message that draws several rows names each one after itself. */
export const findPartKey = (messageId: string, part: string | number): string => `${messageId}#${part}`;

export interface FindQuery {
  text: string;
  pattern: RegExp;
  /** The query's words. A source without them all needs no closer look. */
  words: RegExp[];
}

const escape = (text: string) => text.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");

/** Plain text, any case. A space matches any run of white space, so a phrase
 * is still found where its line wraps in the source. */
export function parseFindQuery(query: string): FindQuery | null {
  const text = query.slice(0, FIND_QUERY_LIMIT).trim();
  if (!text) return null;
  return {
    text,
    pattern: new RegExp(text.split(/\s+/).map(escape).join("\\s+"), "giu"),
    words: (text.match(/[\p{L}\p{N}]+/gu) ?? []).map((word) => new RegExp(word, "iu")),
  };
}

export function countMatches(text: string, { pattern }: FindQuery): number {
  pattern.lastIndex = 0;
  let count = 0;
  while (pattern.exec(text)) count += 1;
  return count;
}

/** Text to search, with its count for the last query. Formatting (Markdown, a
 * diff) only runs for a source that holds the query's words. */
export class FindSource {
  private last: { query: string; count: number } | null = null;
  private formatted: string | null = null;

  constructor(private readonly raw: string, private readonly format?: () => string) {}

  count(query: FindQuery): number {
    if (this.last?.query !== query.text) {
      const count = query.words.every((word) => word.test(this.raw))
        ? countMatches(this.format ? this.formatted ??= this.format() : this.raw, query)
        : 0;
      this.last = { query: query.text, count };
    }
    return this.last!.count;
  }

  /** The page shows another number of matches than the data did: it is right. */
  correct(query: FindQuery, count: number): void {
    this.last = { query: query.text, count };
  }
}

/** One searchable row. */
export const FIND_ROW = "data-find-row";
/** The detail a row opens. */
const FIND_BODY = "data-find-body";

const BLOCKS = new Set([
  "ADDRESS", "ARTICLE", "ASIDE", "BLOCKQUOTE", "BR", "BUTTON", "DD", "DETAILS", "DIV", "DL", "DT", "FIGCAPTION", "FIGURE", "FOOTER",
  "H1", "H2", "H3", "H4", "H5", "H6", "HEADER", "HR", "LI", "MAIN", "NAV", "OL", "P", "PRE", "SECTION", "SUMMARY", "TABLE", "TBODY",
  "TD", "TFOOT", "TH", "THEAD", "TR", "UL",
]);
const IGNORED = new Set(["SCRIPT", "STYLE", "TEMPLATE", "TEXTAREA", "INPUT", "SELECT", "SVG", "svg"]);
/** Decoration, and the app's own words around a message. */
const SKIPPED = '[aria-hidden="true"], [hidden], [data-find-skip], .sr-only';
/** Inline, but a text of its own. */
const SEPARATE = "[data-find-part]";
/** What a closed step says about its detail. It leaves when the step opens, so
 * it is marked in the page but never counted. */
const PREVIEW = "[data-tool-preview]:not([data-find-part])";

export interface FindText {
  text: string;
  nodes: { node: Text; start: number }[];
}

export function collectFindText(root: Element | DocumentFragment): FindText {
  const nodes: FindText["nodes"] = [];
  let text = "";
  const separate = () => {
    if (text && !text.endsWith(FIND_BREAK)) text += FIND_BREAK;
  };
  const visit = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const { data } = node as Text;
      if (!data) return;
      nodes.push({ node: node as Text, start: text.length });
      text += data;
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE && node.nodeType !== Node.DOCUMENT_FRAGMENT_NODE) return;
    const element = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : null;
    if (element && element !== root) {
      if (IGNORED.has(element.tagName) || element.matches(SKIPPED) || element.matches(PREVIEW)) return;
      if (element.hasAttribute(FIND_ROW) || element.hasAttribute(FIND_BODY)) return separate();
    }
    const shadow = element?.shadowRoot;
    const block = !!shadow || (element !== null && (BLOCKS.has(element.tagName) || element.matches(SEPARATE)));
    if (block) separate();
    // A diff draws in its own shadow root. Its lines are the content; line
    // numbers and "12 unmodified lines" are not.
    if (shadow) {
      for (const line of shadow.querySelectorAll("[data-line]")) {
        for (const child of line.childNodes) visit(child);
        separate();
      }
    } else {
      for (const child of node.childNodes) visit(child);
    }
    if (block) separate();
  };
  visit(root);
  return { text, nodes };
}

/** The text of one part of a row in the page. Null while it is not there, or
 * while a diff in it has yet to draw. */
export function collectRowText(row: Element, part: FindPartName): FindText | null {
  const root = part === "head" ? row : ownElements(row, `[${FIND_BODY}]`)[0];
  if (!root || !diffRoots(root).every(isDrawn)) return null;
  return collectFindText(root);
}

export const collectPreviews = (row: Element): FindText[] => ownElements(row, PREVIEW).map(collectFindText);

/** The shadow roots a row's diffs draw in. */
export const diffRoots = (root: Element): ShadowRoot[] =>
  [...root.querySelectorAll("diffs-container")].flatMap(({ shadowRoot }) => shadowRoot ?? []);

/** Whether a diff has its lines yet. */
export const isDrawn = (diff: ShadowRoot): boolean => diff.querySelector("[data-line]") !== null;

const ownElements = (row: Element, selector: string): Element[] =>
  [...row.querySelectorAll(selector)].filter((element) => element.closest(`[${FIND_ROW}]`) === row);

export function findMatches({ text, nodes }: FindText, { pattern }: FindQuery): StaticRange[] {
  const ranges: StaticRange[] = [];
  let index = 0;
  pattern.lastIndex = 0;
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    const start = match.index;
    const end = start + match[0].length;
    while (index + 1 < nodes.length && nodes[index + 1].start <= start) index += 1;
    let last = index;
    while (last + 1 < nodes.length && nodes[last + 1].start < end) last += 1;
    ranges.push(new StaticRange({
      startContainer: nodes[index].node,
      startOffset: start - nodes[index].start,
      endContainer: nodes[last].node,
      endOffset: end - nodes[last].start,
    }));
  }
  return ranges;
}
