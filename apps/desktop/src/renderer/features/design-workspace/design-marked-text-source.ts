// PURPOSE: Reads a text with styled words out of its file. Loaded when such a
// text is about to be edited, because it brings the HTML parser with it.

import { assertSafeDesignHtmlFragment, identifyDesignHtmlNodes } from "@zeros/design-web/html";
import { parse, type DefaultTreeAdapterTypes } from "parse5";

import {
  DESIGN_MARK_TAGS, DESIGN_MARKED_TEXT_MAX_LENGTH, DESIGN_MARKED_TEXT_MAX_MARKS, designRunsText, foldDesignTextRuns,
  type DesignMarkedText, type DesignTextKeeps, type DesignTextMark, type DesignTextRun,
} from "./design-marked-text";

type Element = DefaultTreeAdapterTypes.Element;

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

const attribute = ({ name, value }: { name: string; value: string }) =>
  ` ${name}="${value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;")}"`;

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
      marks[id] = {
        open: source.slice(tags.startTag.startOffset, tags.startTag.endOffset),
        again: `<${child.tagName}${child.attrs.filter(({ name }) => name !== "data-oid" && name !== "id").map(attribute).join("")}>`,
        close: `</${child.tagName}>`,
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
