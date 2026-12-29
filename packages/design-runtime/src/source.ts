import { createHash } from "node:crypto";
import { parse, type DefaultTreeAdapterTypes } from "parse5";
import { registerDesignTemplateContent } from "@zeros/design-web";
import { DESIGN_RUNTIME_SOURCE } from "@zeros/protocol/design-runtime";
import { parseDesignSource } from "./shared-parse";

export interface ElementRecord {
  element: DefaultTreeAdapterTypes.Element;
  oid: string | null;
}

export function elementRecords(
  document: DefaultTreeAdapterTypes.Document,
): ElementRecord[] {
  const records: ElementRecord[] = [];
  const pending: DefaultTreeAdapterTypes.Node[] = [document];
  while (pending.length) {
    const node = pending.pop()!;
    if ("childNodes" in node) {
      for (let index = node.childNodes.length - 1; index >= 0; index -= 1) {
        pending.push(node.childNodes[index]!);
      }
    }
    if ("tagName" in node) {
      const oid =
        node.attrs.find((attribute) => attribute.name === "data-oid")?.value ??
        null;
      records.push({ element: node, oid });
      // Template content is walked too: a declarative shadow root renders,
      // and registering it lets its content reach the host.
      if (node.tagName === "template" && "content" in node) {
        pending.push(registerDesignTemplateContent(node));
      }
    }
  }
  return records;
}

export interface DesignSourceEdit {
  start: number;
  end: number;
  text: string;
}

export function applyDesignSourceEdits(
  source: string,
  edits: readonly DesignSourceEdit[],
): string {
  const chunks: string[] = [];
  let cursor = 0;
  for (const edit of [...edits].sort(
    (left, right) => left.start - right.start || right.end - left.end,
  )) {
    if (
      !Number.isInteger(edit.start) ||
      !Number.isInteger(edit.end) ||
      edit.start < 0 ||
      edit.end < edit.start ||
      edit.end > source.length
    ) {
      throw new Error("Invalid Design source edit range.");
    }
    // An outer removal owns its nested ranges. Applying the inner edit first
    // would shift offsets and cause the outer edit to erase following content.
    if (edit.start < cursor) {
      if (edit.end <= cursor) continue;
      throw new Error("Overlapping Design source edits.");
    }
    chunks.push(source.slice(cursor, edit.start), edit.text);
    cursor = edit.end;
  }
  chunks.push(source.slice(cursor));
  return chunks.join("");
}

function attributeRemovalStart(source: string, start: number): number {
  let cursor = start;
  while (cursor > 0 && /\s/.test(source[cursor - 1] ?? "")) cursor -= 1;
  return cursor;
}

/** The characters a browser drops from a URL can't hide its scheme here. */
function urlText(value: string): string {
  return [...value]
    .filter((character) => {
      const codePoint = character.codePointAt(0) ?? 0;
      return codePoint > 0x20 && codePoint !== 0x7f;
    })
    .join("")
    .toLowerCase();
}

function activeUrl(value: string): boolean {
  const normalized = urlText(value);
  if (
    normalized.startsWith("javascript:") ||
    normalized.startsWith("vbscript:")
  ) {
    return true;
  }
  if (!normalized.startsWith("data:")) return false;
  // Local design assets are inlined into these exact passive raster forms.
  // Every other data payload is authored active content and is removed,
  // including SVG and text MIME types that can carry markup or script.
  return !/^data:image\/(?:avif|gif|jpeg|png|webp);base64,[a-z0-9+/]*={0,2}$/i.test(
    normalized,
  );
}

/** What a link that leaves the design points at in a rendered frame. It still
 * looks like a link, and no surface, played or not, can load its address. */
const LINK_IN_FRAME = "#zeros-web-address";

function leavesDesign(value: string): boolean {
  return /^(?:[/\\]{2}|[a-z][a-z0-9+.-]*:)/.test(urlText(value));
}

const isLink = ({ tagName }: DefaultTreeAdapterTypes.Element) => tagName === "a" || tagName === "area";

/** An SVG can give a link its address later, by an animation. */
const movesAddress = ({ tagName, attrs }: DefaultTreeAdapterTypes.Element) => (tagName === "set" || tagName === "animate") &&
  attrs.some(({ name, value }) => name.toLowerCase() === "attributename" && /^(?:xlink:)?href$/i.test(value.trim()));

/** The parser here drops links from a `select`, a browser may show them. */
const TAGS = /<!--[^]*?-->|<\/?([a-z][^\s/>]*)(?:"[^"]*"|'[^']*'|[^'">])*>/gi;

/** Remove active authored markup using parse5's decoded attribute values and
 * exact source locations. Regex sanitizers inspect encoded text rather than
 * the DOM the browser executes, so `java&#115;cript:` and mixed/unquoted event
 * handlers bypass them. This parser-backed sanitizer is shared by srcDoc and
 * custom-protocol rendering. */
export function sanitizeDesignFrameMarkup(source: string): string {
  const document = parseDesignSource(source);
  const edits: DesignSourceEdit[] = [];
  const urlAttributes = new Set([
    "action",
    "formaction",
    "href",
    "poster",
    "src",
  ]);
  // Records are in parent-first order. A template's children belong to
  // its content fragment, including when another component is nested in it.
  const closed = new Set<DefaultTreeAdapterTypes.ParentNode>();
  for (const { element } of elementRecords(document)) {
    const inside = element.parentNode !== null && closed.has(element.parentNode);
    if (inside) closed.add(element);
    if (element.tagName === "template" && "content" in element &&
        (inside || element.attrs.some(attr => attr.name === "shadowrootmode" && attr.value.toLowerCase() === "closed")))
      closed.add((element as DefaultTreeAdapterTypes.Template).content);
    const plainLink = inside && isLink(element);
    const location = element.sourceCodeLocation;
    const httpEquiv = element.attrs
      .find((attribute) => attribute.name === "http-equiv")
      ?.value.trim()
      .toLowerCase();
    const removeElement =
      element.tagName === "script" ||
      element.tagName === "base" ||
      element.tagName === "iframe" ||
      element.tagName === "object" ||
      element.tagName === "embed" ||
      movesAddress(element) ||
      (element.tagName === "meta" &&
        (httpEquiv === "content-security-policy" || httpEquiv === "refresh"));
    if (removeElement) {
      if (location) {
        edits.push({
          start: location.startOffset,
          end: location.endOffset,
          text: "",
        });
      }
      continue;
    }
    if (element.tagName === "select" && location) {
      for (const tag of source.slice(location.startOffset, location.endOffset).matchAll(TAGS)) {
        const start = location.startOffset + tag.index;
        if (/^a(?:rea)?$/i.test(tag[1] ?? "")) edits.push({ start, end: start + tag[0].length, text: "" });
      }
    }
    for (const attribute of element.attrs) {
      const name = attribute.name.toLowerCase();
      const dangerous =
        name.startsWith("on") ||
        name === "srcdoc" ||
        (plainLink && (name === "href" || name === "xlink:href")) ||
        (urlAttributes.has(name) && activeUrl(attribute.value));
      const away = !dangerous && name === "href" && isLink(element) && leavesDesign(attribute.value);
      if (!dangerous && !away) continue;
      // parse5 decodes namespace-qualified attributes (`xlink:href`) to
      // name="href", prefix="xlink", while its location map retains the raw
      // qualified spelling. Check that spelling first so active SVG links are
      // removed from the exact authored range too.
      const qualifiedName = attribute.prefix
        ? `${attribute.prefix}:${attribute.name}`
        : attribute.name;
      const attributeLocation =
        location?.attrs?.[qualifiedName] ?? location?.attrs?.[attribute.name];
      if (!attributeLocation) continue;
      if (away) {
        edits.push({ start: attributeLocation.startOffset, end: attributeLocation.endOffset, text: `${qualifiedName}="${LINK_IN_FRAME}"` });
        continue;
      }
      edits.push({
        start: attributeRemovalStart(source, attributeLocation.startOffset),
        end: attributeLocation.endOffset,
        text: "",
      });
    }
  }
  return applyDesignSourceEdits(source, edits);
}

export function createDesignRuntimeScript(sourceVersion: string): {
  markup: string;
  cspSource: string;
} {
  const body =
    `window.__zerosDesignSourceVersion=${JSON.stringify(sourceVersion)};` +
    DESIGN_RUNTIME_SOURCE;
  const digest = createHash("sha256").update(body).digest("base64");
  return {
    markup: `<script data-zeros-design-runtime>${body}</script>`,
    cspSource: `'sha256-${digest}'`,
  };
}

export function insertDesignRuntimeScript(
  source: string,
  sourceVersion: string,
): { html: string; cspSource: string } {
  const runtime = createDesignRuntimeScript(sourceVersion);
  const document = parse(source, { sourceCodeLocationInfo: true });
  const records = elementRecords(document);
  const body = records.find(
    ({ element }) => element.tagName === "body",
  )?.element;
  const html = records.find(
    ({ element }) => element.tagName === "html",
  )?.element;
  const insertAt =
    body?.sourceCodeLocation?.endTag?.startOffset ??
    html?.sourceCodeLocation?.endTag?.startOffset ??
    source.length;
  return {
    html: `${source.slice(0, insertAt)}${runtime.markup}${source.slice(insertAt)}`,
    cspSource: runtime.cspSource,
  };
}

export function insertDesignHeadMarkup(source: string, markup: string, afterStyles = false): string {
  const document = parseDesignSource(source);
  const records = elementRecords(document);
  const html = records.find(
    ({ element }) => element.tagName === "html",
  )?.element;
  // Equally specific rules for a paste must follow the existing sheets.
  let lastStyle: number | undefined;
  if (afterStyles) {
    for (const { element } of records) {
      if (element.parentNode?.nodeName === "head" && (element.tagName === "style" || element.tagName === "link"))
        lastStyle = element.sourceCodeLocation?.endOffset ?? lastStyle;
    }
  }
  // An implicit head still accepts metadata after the opening html/doctype.
  // Keep the doctype first so inserting styles cannot switch to quirks mode.
  const insertAt =
    lastStyle ?? explicitHeadEnd(records) ??
    html?.sourceCodeLocation?.startTag?.endOffset ??
    document.childNodes.find((node) => node.nodeName === "#documentType")
      ?.sourceCodeLocation?.endOffset ??
    0;
  return `${source.slice(0, insertAt)}${markup}${source.slice(insertAt)}`;
}

function explicitHeadEnd(records: readonly ElementRecord[]): number | undefined {
  return records.find(({ element }) => element.tagName === "head")?.element
    .sourceCodeLocation?.startTag?.endOffset;
}

/** Where `insertDesignHeadMarkup` puts markup in any text that differs from
 * `document`'s only after its explicit head tag: that text parses to the same
 * head, so the parse need not be repeated. Undefined without such a tag. */
export function explicitDesignHeadEnd(
  document: DefaultTreeAdapterTypes.Document,
): number | undefined {
  return explicitHeadEnd(elementRecords(document));
}

/** Theme names a frame can be shown in, as the canvas Themes control uses. */
export const DESIGN_THEME_NAME = /^[a-z][a-z0-9_-]{0,63}$/;

/** Show a frame in a named theme the way the canvas Themes control does:
 * `data-zd-theme` on the document element, replacing any authored value. */
export function withDesignTheme(source: string, theme: string): string {
  if (!DESIGN_THEME_NAME.test(theme)) throw new Error("Design theme is invalid.");
  const attribute = `data-zd-theme="${theme}"`;
  const document = parse(source, { sourceCodeLocationInfo: true });
  const html = elementRecords(document).find(
    ({ element }) => element.tagName === "html",
  )?.element;
  const location = html?.sourceCodeLocation;
  const authored = location?.attrs?.["data-zd-theme"];
  if (authored) {
    return `${source.slice(0, authored.startOffset)}${attribute}${source.slice(authored.endOffset)}`;
  }
  if (location?.startTag) {
    const at = location.startTag.startOffset + "<html".length;
    return `${source.slice(0, at)} ${attribute}${source.slice(at)}`;
  }
  // Without an authored html tag, add one after the doctype so the document
  // keeps its standards mode.
  const at =
    document.childNodes.find((node) => node.nodeName === "#documentType")
      ?.sourceCodeLocation?.endOffset ?? 0;
  return `${source.slice(0, at)}<html ${attribute}>${source.slice(at)}`;
}

export function escapeText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function escapeAttribute(value: string): string {
  return escapeText(value).replace(/"/g, "&quot;");
}
