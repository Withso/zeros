// ============================================
// MODULE: Live page capture
// PURPOSE: Turns markup and CSS picked from a live page into a fragment a
//          Design frame accepts: no scripts, handlers, embedded documents or
//          references that leave the frame, every declaration one the Design
//          checks allow, and the result marked as captured. The page runs
//          code the person did not write, so everything it sends is cleaned
//          here and checked again by the engine.
// USED IN: DesignCanvasLivePage (Make frame)
// ============================================

import { parseFragment, serialize, type DefaultTreeAdapterTypes } from "parse5";
import postcss from "postcss";
import {
  assertSafeDesignHtmlFragment,
  normalizeDesignCssProperty,
  validateDesignCssValue,
} from "@zeros/design-web";

type Node = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;
type ParentNode = DefaultTreeAdapterTypes.ParentNode;

/** The engine refuses a larger capture; refusing here says why sooner. */
export const DESIGN_LIVE_CAPTURE_MAX = 400_000;

/** Elements that run, embed or fetch something, or only make sense in a head. */
const DROPPED_ELEMENTS = new Set([
  "script", "noscript", "iframe", "frame", "frameset", "object", "embed", "applet", "portal",
  "base", "link", "meta", "title", "style", "template",
  // SVG animation can set attributes, addresses included; a frame is static.
  "animate", "set", "animatemotion", "animatetransform", "discard",
]);

/** Attributes that hold an address. Only an in-document anchor survives:
 * Design frames reference their own assets, which a capture does not bring. */
const URL_ATTRIBUTES = new Set([
  "src", "href", "action", "formaction", "poster", "background", "cite", "data", "longdesc",
  "ping", "manifest", "usemap", "codebase", "xlink:href", "srcset", "imagesrcset", "lowsrc",
  "dynsrc", "profile", "classid", "archive", "icon",
]);

const DROPPED_AT_RULES = new Set(["import", "font-face", "namespace", "charset"]);

function keptAddress(name: string, value: string): boolean {
  return (name === "href" || name === "xlink:href") && value.trim().startsWith("#");
}

/** Images and fonts stay behind: a frame only references its own assets, and
 * a capture brings none. A backslash can spell a function name in escapes, so
 * a value holding one is dropped too. */
function referencesNothing(value: string): boolean {
  return !/\\|url\(|image-set\(|image\(|src\(|element\(|expression\(|-moz-binding|behavior\s*:/i.test(value);
}

function keptDeclaration(property: string, value: string): boolean {
  if (!referencesNothing(value)) return false;
  try {
    validateDesignCssValue(normalizeDesignCssProperty(property), value);
    return true;
  } catch {
    return false;
  }
}

/** The stylesheet with imports, fonts and every declaration the Design checks
 * refuse removed. Unparseable CSS is dropped as a whole. */
export function designLiveCaptureCss(css: string): string {
  let root: postcss.Root;
  try {
    root = postcss.parse(css);
  } catch {
    return "";
  }
  root.walkComments((comment) => { comment.remove(); });
  root.walkAtRules((rule) => {
    if (DROPPED_AT_RULES.has(rule.name.toLowerCase())) rule.remove();
  });
  root.walkDecls((declaration) => {
    if (!keptDeclaration(declaration.prop, declaration.value)) declaration.remove();
  });
  root.walkRules((rule) => {
    if (!rule.nodes?.length) rule.remove();
  });
  return root.toString().replace(/<\/style/gi, "<\\/style");
}

function cleanInlineStyle(style: string): string | null {
  let root: postcss.Root;
  try {
    root = postcss.parse(`a{${style}}`);
  } catch {
    return null;
  }
  const rule = root.first;
  if (root.nodes.length !== 1 || rule?.type !== "rule") return null;
  const kept: string[] = [];
  for (const node of rule.nodes ?? []) {
    if (node.type === "decl" && keptDeclaration(node.prop, node.value))
      kept.push(`${node.prop}: ${node.value}${node.important ? " !important" : ""}`);
  }
  return kept.length ? kept.join("; ") : null;
}

function cleanElement(element: Element): void {
  element.attrs = element.attrs.flatMap((attribute) => {
    const name = attribute.name.toLowerCase();
    if (name.startsWith("on") || name === "srcdoc" || name === "data-oid" || name.startsWith("data-zd-") || name.startsWith("data-zeros")) return [];
    if (URL_ATTRIBUTES.has(name)) return keptAddress(name, attribute.value) ? [attribute] : [];
    if (name === "style") {
      const style = cleanInlineStyle(attribute.value);
      return style ? [{ ...attribute, value: style }] : [];
    }
    return [attribute];
  });
}

function cleanChildren(parent: ParentNode): void {
  parent.childNodes = parent.childNodes.filter((node: Node) => {
    if (node.nodeName === "#comment") return false;
    if (!("tagName" in node)) return true;
    if (DROPPED_ELEMENTS.has(node.tagName.toLowerCase())) return false;
    cleanElement(node);
    cleanChildren(node);
    return true;
  });
}

const escapeAttribute = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Where the capture came from, as `data-zd-captured` names it: the page's
 * origin and path, without its query or fragment. */
export function designLiveCaptureSource(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.host}${parsed.pathname === "/" ? "" : parsed.pathname}`.slice(0, 200);
  } catch {
    return "live page";
  }
}

/** One fragment for a new frame's root: the cleaned stylesheet and markup
 * inside a root marked as captured. Throws with a reason the person can read
 * when nothing usable is left or it is too large. */
export function designLiveCaptureHtml(input: { html: string; css: string; url: string; name: string }): string {
  const fragment = parseFragment(input.html);
  cleanChildren(fragment);
  const markup = serialize(fragment).trim();
  if (!markup) throw new Error("Nothing on that part of the page can become a frame.");
  const css = designLiveCaptureCss(input.css);
  const html = `<div data-zd-captured="${escapeAttribute(designLiveCaptureSource(input.url))}" data-name="${escapeAttribute(input.name)}">${
    css.trim() ? `<style>${css}</style>` : ""
  }${markup}</div>`;
  if (html.length > DESIGN_LIVE_CAPTURE_MAX) throw new Error("That part of the page is too large for one frame. Pick a smaller part.");
  assertSafeDesignHtmlFragment(html);
  return html;
}
