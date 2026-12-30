import { httpOrigin } from "./page-notices";

/** Where a file comes from: the site of its own link, and the page itself for
 * a file the page built (`data:`, or `blob:` of a page without an origin). */
export function downloadSite(url: string, pageUrl: string): string | null {
  return httpOrigin(url.startsWith("blob:") ? url.slice("blob:".length) : url) ?? httpOrigin(pageUrl);
}

/** A page without a title is called by its address, which names no file. */
export function pageTitle(title: string, pageUrl: string): string {
  const text = title.trim();
  if (!text) return "";
  const address = pageUrl.replace(/^[a-z]+:\/\//i, "");
  return address === text || (text.includes(".") && address.startsWith(text)) || text.startsWith(`${address.split("/")[0]}/`)
    ? ""
    : text;
}
