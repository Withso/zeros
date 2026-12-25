// PURPOSE: Where something the canvas shows stands in its file: a layer by its
// opening tag, a value by its declaration. Loaded when a person asks for the
// code, because it brings the parsers with it.

import { identifyDesignHtmlNodes } from "@zeros/design-web/html";
import { DESIGN_RUNTIME_DOCUMENT_BODY_ID } from "@zeros/protocol/design-runtime";
import { parse, type DefaultTreeAdapterTypes } from "parse5";
import postcss, { type Rule } from "postcss";

import type { DesignCodePlace } from "./design-show-code";

type Element = DefaultTreeAdapterTypes.Element;

function* elementsOf(source: string): Generator<Element> {
  const document = parse(source, { sourceCodeLocationInfo: true });
  // A file needs no ids of its own: the others have those the canvas uses.
  identifyDesignHtmlNodes(document);
  const left: DefaultTreeAdapterTypes.Node[] = [document];
  while (left.length) {
    const node = left.pop()!;
    if ("tagName" in node) {
      yield node;
      if ("content" in node) left.push(node.content);
    }
    if ("childNodes" in node) left.push(...[...node.childNodes].reverse());
  }
}

/** The line and column of an offset, both from 1. */
function placeAt(source: string, offset: number): DesignCodePlace {
  const before = source.slice(0, offset);
  return { line: before.split("\n").length, column: offset - (before.lastIndexOf("\n") + 1) + 1 };
}

/** The opening tag of a layer, or a property that its style attribute sets. */
export function designLayerPlace(source: string, nodeId: string, property?: string): DesignCodePlace | null {
  for (const element of elementsOf(source)) {
    const location = element.sourceCodeLocation;
    const own = nodeId === DESIGN_RUNTIME_DOCUMENT_BODY_ID ? element.tagName === "body"
      : element.attrs.some(({ name, value }) => name === "data-oid" && value === nodeId);
    if (!own || !location?.startTag) continue;
    if (!property) return { line: location.startTag.startLine, column: location.startTag.startCol };
    const style = location.attrs?.style;
    const at = style ? declarationAt(source.slice(style.startOffset, style.endOffset), property) : -1;
    return at < 0 ? null : placeAt(source, style!.startOffset + at);
  }
  return null;
}

/** Where `property:` begins in a style attribute as written. */
function declarationAt(attribute: string, property: string): number {
  for (let from = attribute.indexOf("="); from >= 0;) {
    const at = attribute.indexOf(property, from + 1);
    if (at < 0) return -1;
    if (/[;"'\s=]/.test(attribute[at - 1] ?? "") && /^\s*:/.test(attribute.slice(at + property.length))) return at;
    from = at;
  }
  return -1;
}

export interface DesignRuleQuery {
  /** The selector as the browser reports it. */
  selector: string;
  /** The property, then the shorthands that can set it, nearest first. */
  properties: readonly string[];
  value: string;
}

/** The declaration a rule sets a value with, in a stylesheet or in the style
 * elements of a frame. Null when the file does not say it, such as a utility
 * class that is built from other files. */
export function designRulePlace(source: string, query: DesignRuleQuery, html: boolean): DesignCodePlace | null {
  let best: DesignCodePlace | null = null, rank = 0;
  for (const { css, line, column } of html ? styleElements(source) : [{ css: source, line: 1, column: 1 }]) {
    for (const found of rulesOf(css, query.selector)) {
      const declarations = found.nodes.filter((node) => node.type === "decl").reverse();
      const named = query.properties.map((property) => declarations.find((node) => node.prop.toLowerCase() === property)).find(Boolean);
      // Of several rules the one that says the value, then one that sets the
      // property, then the last, as the cascade reads them.
      const next = named ? plain(named.value) === plain(query.value) ? 3 : 2 : 1;
      const start = (named ?? found).source?.start;
      if (!start || next < rank) continue;
      rank = next;
      best = { line: line + start.line - 1, column: start.line === 1 ? column + start.column - 1 : start.column };
    }
  }
  return best;
}

function* styleElements(source: string): Generator<{ css: string; line: number; column: number }> {
  for (const element of elementsOf(source)) {
    if (element.tagName !== "style") continue;
    const text = element.childNodes.find((node): node is DefaultTreeAdapterTypes.TextNode => node.nodeName === "#text");
    const location = text?.sourceCodeLocation;
    if (location) yield { css: source.slice(location.startOffset, location.endOffset), line: location.startLine, column: location.startCol };
  }
}

function rulesOf(css: string, selector: string): Rule[] {
  const wanted = plainSelector(selector), found: Rule[] = [];
  try {
    postcss.parse(css).walkRules((rule) => { if (plainSelector(rule.selector) === wanted) found.push(rule); });
  } catch {
    // Not plain CSS, such as a Sass file: the layer's own line answers.
  }
  return found;
}

const plain = (value: string) => value.replace(/\s+/g, " ").trim().toLowerCase();

/** A selector as the browser writes it, whatever its spacing and quotes. */
function plainSelector(selector: string): string {
  return selector.replace(/\/\*[\s\S]*?\*\//g, "").replace(/'/g, '"').replace(/=\s*([\w-]+)\s*\]/g, '="$1"]')
    .replace(/(^|[^:]):(before|after|first-line|first-letter)\b/g, "$1::$2")
    .replace(/\s+/g, " ").replace(/\s*([>+~,])\s*/g, "$1").trim();
}
