// PURPOSE: Where something the canvas shows stands in its file: a layer by its
// opening tag, a value by its declaration. Loaded when a person asks for the
// code, because it brings the parsers with it.

import { cssPropertyLonghands } from "@zeros/design-core/css-longhands";
import { identifyDesignHtmlNodes } from "@zeros/design-web/html";
import { DESIGN_RUNTIME_DOCUMENT_BODY_ID } from "@zeros/protocol/design-runtime";
import { parse, type DefaultTreeAdapterTypes } from "parse5";
import postcss, { type AtRule, type Declaration, type Node, type Rule } from "postcss";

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

/** The opening tag of a layer, or the declaration of its style attribute that
 * sets a property. */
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

/** Where the last declaration that sets a property begins in a style
 * attribute as written: the last one counts. */
function declarationAt(attribute: string, property: string): number {
  let at = -1;
  for (const match of attribute.matchAll(/([;"'\s=])([\w-]+)\s*:/g)) if (sets(match[2]!, property)) at = match.index + match[1]!.length;
  return at;
}

/** Whether a declaration of `name` sets all of a property: itself or one of
 * its shorthands. */
function sets(name: string, property: string): boolean {
  if (name === property) return true;
  const longhands = cssPropertyLonghands(name);
  return [...cssPropertyLonghands(property)].every((longhand) => longhands.has(longhand));
}

export interface DesignRuleQuery {
  /** The selector as the browser reports it. */
  selector: string;
  property: string;
  /** The winning value, also as the browser reports it. */
  value: string;
  /** The frame's size, for the media queries in the file. */
  size?: { width: number; height: number };
}

/** The declaration a rule sets a value with, in a stylesheet or in the style
 * elements of a frame. Null when the file does not say it, such as a utility
 * class that is built from other files. */
export function designRulePlace(source: string, query: DesignRuleQuery, html: boolean): DesignCodePlace | null {
  const media = mediaMatcher(query.size), selected = selectorMatcher(query.selector), value = asBrowser(query.property, query.value, query.property);
  let best: DesignCodePlace | null = null, rank = 0;
  try {
    for (const { css, line, column } of html ? styleElements(source) : [{ css: source, line: 1, column: 1 }]) {
      for (const found of rulesOf(css)) {
        if (!selected(found.selector)) continue;
        const named = found.nodes.filter((node): node is Declaration => node.type === "decl" && sets(node.prop, query.property)).at(-1);
        const around = atRulesOf(found);
        // Of several rules: one that sets the property, one that applies now,
        // one that says the value, one outside of layers, then the last.
        const next = 1 + (named ? 8 : 0) + (around.every((rule) => applies(rule, media.matches)) ? 4 : 0) +
          (named && asBrowser(named.prop, named.value, query.property) === value ? 2 : 0) + (around.some(({ name }) => name === "layer") ? 0 : 1);
        const start = (named ?? found).source?.start;
        if (!start || next < rank) continue;
        rank = next;
        best = { line: line + start.line - 1, column: start.line === 1 ? column + start.column - 1 : start.column };
      }
    }
  } finally {
    media.dispose();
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

function rulesOf(css: string): Rule[] {
  const found: Rule[] = [];
  try {
    postcss.parse(css).walkRules((rule) => { found.push(rule); });
  } catch {
    // Not plain CSS, such as a Sass file: the layer's own line answers.
  }
  return found;
}

function atRulesOf(rule: Rule): AtRule[] {
  const around: AtRule[] = [];
  for (let parent: Node | undefined = rule.parent; parent; parent = parent.parent) if (parent.type === "atrule") around.push(parent as AtRule);
  return around;
}

/** Whether what stands in this block counts in the frame now. */
function applies({ name, params }: AtRule, media: (query: string) => boolean): boolean {
  if (name === "media") return media(params);
  return name !== "supports" || typeof CSS === "undefined" || CSS.supports(params);
}

/** Media queries as the frame answers them: by its own size, not by the
 * window's. The page that is asked is made for the first question only. */
function mediaMatcher(size: DesignRuleQuery["size"]) {
  let page: HTMLIFrameElement | null = null;
  return {
    matches: (query: string) => {
      if (!size || typeof document === "undefined") return true;
      if (!page) {
        page = document.createElement("iframe");
        Object.assign(page.style, { position: "fixed", visibility: "hidden", border: "0", width: `${size.width}px`, height: `${size.height}px` });
        document.body.append(page);
      }
      return page.contentWindow?.matchMedia(query).matches ?? true;
    },
    dispose: () => page?.remove(),
  };
}

const plain = (value: string) => value.replace(/\s+/g, " ").trim().toLowerCase();

/** What a declaration gives a property, in the browser's own spelling: the
 * file says #ffeecc where the browser reports rgb(255, 238, 204). */
function asBrowser(name: string, value: string, property: string): string {
  if (typeof document === "undefined") return plain(value);
  const { style } = document.createElement("i");
  style.setProperty(name, value);
  return plain(style.getPropertyValue(property) || value);
}

/** Compares selectors as the browser writes them, whatever their spacing and
 * quotes in the file. */
function selectorMatcher(selector: string): (written: string) => boolean {
  const wanted = plainSelector(selector), sheet = typeof CSSStyleSheet === "undefined" ? null : new CSSStyleSheet();
  return (written) => {
    if (plainSelector(written) === wanted) return true;
    try {
      const rule = sheet?.cssRules[sheet.insertRule(`${written}{}`)];
      sheet?.deleteRule(0);
      return !!rule && plainSelector((rule as CSSStyleRule).selectorText) === wanted;
    } catch {
      return false;
    }
  };
}

function plainSelector(selector: string): string {
  return selector.replace(/\/\*[\s\S]*?\*\//g, "").replace(/'/g, '"').replace(/=\s*([\w-]+)\s*\]/g, '="$1"]')
    .replace(/(^|[^:]):(before|after|first-line|first-letter)\b/g, "$1::$2")
    .replace(/\s+/g, " ").replace(/\s*([>+~,])\s*/g, "$1").trim();
}
