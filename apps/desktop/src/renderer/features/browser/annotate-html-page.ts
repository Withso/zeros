// An HTML file, or an HTML artifact of a chat, as the page a note belongs to.
//
// Such a page has no address on the web. Its notes carry a `zeros-html:` name
// in the fields a web page's address has, so the rest of Annotate treats both
// alike. Only Zeros writes these names: a page can't report one.

import type { AnnotatePages } from "./annotate-model";

export type HtmlPage =
  | { kind: "file"; path: string }
  /** An artifact without a file: the message that shows it. */
  | { kind: "artifact"; id: string; title: string };

const SCHEME = "zeros-html:";
const PAGE_MAX = 32_768;

/** On one line and valid text, so a name can't add lines to what the agent reads. */
const line = (value: string): string =>
  // eslint-disable-next-line no-control-regex -- matching control characters is the purpose
  value.replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, " ").replace(/[\ud800-\udfff]/gu, "\ufffd").trim();

export function htmlPageUrl(page: HtmlPage): string {
  const parts = page.kind === "file" ? ["file", page.path] : ["artifact", page.id, line(page.title)];
  return SCHEME + parts.map(encodeURIComponent).join("/");
}

export function parseHtmlPage(url: string): HtmlPage | null {
  if (typeof url !== "string" || url.length > PAGE_MAX || !url.startsWith(SCHEME)) return null;
  let parts: string[];
  try {
    parts = url.slice(SCHEME.length).split("/").map(decodeURIComponent);
  } catch {
    return null;
  }
  const [kind, name, title] = parts;
  if (!name) return null;
  const page: HtmlPage | null =
    kind === "file" ? { kind, path: name } : kind === "artifact" && title !== undefined ? { kind, id: name, title } : null;
  return page && htmlPageUrl(page) === url ? page : null;
}

/** What a person and the agent call the page. */
export const htmlPageLabel = (page: HtmlPage): string => line(page.kind === "file" ? page.path : page.title);

/** What Annotate asks of the page it is on. */
export const HTML_PAGES: AnnotatePages = {
  key: (url) => (parseHtmlPage(url) ? url : null),
  label: (url) => {
    const page = parseHtmlPage(url);
    return page ? htmlPageLabel(page) : url;
  },
  from: "HTML pages",
};

/** Where a note was made, as the agent reads it. */
export function annotatePageLine(pageUrl: string, href = ""): string {
  const page = parseHtmlPage(pageUrl);
  return page ? `${page.kind}: ${htmlPageLabel(page)}` : `url: ${href || pageUrl}`;
}

/** The notes on a workspace's HTML files, in Files. */
export const htmlFileNotesScope = (workspace: string): string => `${SCHEME}files/${workspace}`;

/** The notes on an artifact in a chat: one list for its file, or for the card when it has none. */
export const htmlCardNotesScope = (chatId: string, page: HtmlPage): string =>
  `${SCHEME}chat/${encodeURIComponent(chatId)}/${page.kind}/${page.kind === "file" ? page.path : page.id}`;
