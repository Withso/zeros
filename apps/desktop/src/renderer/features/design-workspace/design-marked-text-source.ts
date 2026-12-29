// PURPOSE: Reads a text with styled words out of its file. Loaded when such a
// text is about to be edited, because it brings the HTML parser with it.

import { designInlineDeclarations } from "@zeros/design-web/css";
import { assertSafeDesignHtmlFragment, identifyDesignHtmlNodes } from "@zeros/design-web/html";
import { parse, type DefaultTreeAdapterTypes } from "parse5";

import {
  DESIGN_MARK_TAGS, DESIGN_MARKED_TEXT_MAX_LENGTH, DESIGN_MARKED_TEXT_MAX_MARKS, designHtmlAttribute, designRunsText, foldDesignTextRuns,
  type DesignMarkedText, type DesignTextKeeps, type DesignTextMark, type DesignTextRun,
} from "./design-marked-text";

type Element = DefaultTreeAdapterTypes.Element;

const IDS: ReadonlySet<string> = new Set(["data-oid", "id"]);
/** What only a link has. */
const LINK: ReadonlySet<string> = new Set(["download", "href", "hreflang", "ping", "referrerpolicy", "rel", "target", "type"]);

const idOf = (element: Element) => element.attrs.find(({ name }) => name === "data-oid")?.value;

function elementWithId(root: DefaultTreeAdapterTypes.Node, nodeId: string): Element | null {
  const left = [root];
  while (left.length) {
    const node = left.pop()!;
    if ("tagName" in node && idOf(node) === nodeId) return node;
    if ("childNodes" in node) left.push(...node.childNodes);
  }
  return null;
}

/** Null for a style that single values can't be taken out of or added to. */
function cssOf(style: string): Record<string, string> | null {
  const css: Record<string, string> = {};
  let read = 0;
  for (const { property, value, important, start, end } of designInlineDeclarations(style)) {
    if (important || !value || style.slice(read, start).trim()) return null;
    delete css[property];
    css[property] = value;
    read = end;
  }
  return style.slice(read).trim() ? null : css;
}

/** Null when saving the text could lose or change something it holds: a word
 * from an option, an element without a letter, a note, a tag that never ends. */
export function readDesignMarkedText(source: string, file: string, nodeId: string, keeps: DesignTextKeeps): DesignMarkedText | null {
  const document = parse(source, { sourceCodeLocationInfo: true });
  // A file needs no ids of its own: the others have those the canvas uses.
  identifyDesignHtmlNodes(document);
  const layer = elementWithId(document, nodeId), place = layer?.sourceCodeLocation;
  if (!layer || !place?.startTag || !place.endTag) return null;
  const inside = source.slice(place.startTag.endOffset, place.endTag.startOffset);
  if (inside.includes("{{")) return null;
  try {
    assertSafeDesignHtmlFragment(inside, file);
  } catch {
    // The file is refused as it stands, so a change to it would be as well.
    return null;
  }

  const marks: Record<string, DesignTextMark> = {}, runs: DesignTextRun[] = [];
  const read = (parent: Element, around: readonly string[]): boolean => {
    for (const child of parent.childNodes) {
      if (child.nodeName === "#text" && "value" in child) {
        // In a file a line may end anywhere; only `<br>` breaks it on screen.
        runs.push({ text: keeps.lines ? child.value : child.value.replace(/\n/g, " "), marks: around });
        continue;
      }
      if (!("tagName" in child)) return false;
      if (child.tagName === "br") {
        // A line break with a style, such as one for wide screens only, is no letter.
        if (child.attrs.some(({ name }) => name !== "data-oid")) return false;
        runs.push({ text: "\n", marks: around });
        continue;
      }
      const id = idOf(child), tags = child.sourceCodeLocation;
      if (!id || !tags?.startTag || !tags.endTag || marks[id] || !DESIGN_MARK_TAGS.has(child.tagName) ||
        child.attrs.some(({ name }) => name.startsWith("data-zd-") || name === "slot")) return false;
      const written = (names: (name: string) => boolean) =>
        child.attrs.filter(({ name }) => names(name)).map(({ name, value }) => designHtmlAttribute(name, value)).join("");
      const css = cssOf(child.attrs.find(({ name }) => name === "style")?.value ?? ""), link = child.tagName === "a";
      marks[id] = {
        open: source.slice(tags.startTag.startOffset, tags.startTag.endOffset),
        again: `<${child.tagName}${written((name) => !IDS.has(name))}>`,
        close: `</${child.tagName}>`,
        tag: child.tagName,
        ids: written((name) => IDS.has(name)),
        attributes: written((name) => !IDS.has(name) && !(css && name === "style") && !(link && LINK.has(name))),
        css,
        ...(link ? { link: {
          address: child.attrs.find(({ name }) => name === "href")?.value ?? "", attributes: written((name) => name !== "href" && LINK.has(name)),
        } } : {}),
      };
      if (!read(child, [...around, id])) return false;
    }
    return true;
  };
  if (!read(layer, []) || Object.keys(marks).length > DESIGN_MARKED_TEXT_MAX_MARKS) return null;
  const folded = foldDesignTextRuns(runs, keeps), text = designRunsText(folded);
  if (!text.trim() || text.length > DESIGN_MARKED_TEXT_MAX_LENGTH) return null;
  for (const [id, mark] of Object.entries(marks)) {
    const inside = folded.filter((run) => run.marks.includes(id));
    if (!inside.length) return null;
    if (!inside.some((run) => run.text.trim())) marks[id] = { ...mark, blank: true };
  }
  return { runs: folded, marks, keeps };
}
