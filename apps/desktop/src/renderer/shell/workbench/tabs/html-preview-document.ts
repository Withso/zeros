import DOMPurify from "dompurify";

/** A relative stylesheet's text or a relative image as a data URL, read
 *  through the workspace file reader. Null when it can't be shown. */
export type HtmlPreviewAsset = { kind: "css"; text: string } | { kind: "image"; dataUrl: string };
export type HtmlPreviewAssetLoader = (path: string) => Promise<HtmlPreviewAsset | null>;

/** Nothing leaves the frame: no scripts, network, frames, forms or base
 *  rewrites. Styles are inline and images and fonts are data URLs. */
export const HTML_PREVIEW_CSP =
  "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src 'none'; connect-src 'none'; frame-src 'none'; child-src 'none'; worker-src 'none'; object-src 'none'; manifest-src 'none'; base-uri 'none'; form-action 'none'";

const MAX_ASSETS = 64;
const REMOVED = "script, noscript, template, base, meta, link, iframe, frame, frameset, object, embed, applet, portal, audio, video, source, track";

/** Resolve `reference` from the file at `from` (both workspace-relative).
 *  Only plain relative references inside the workspace resolve; URLs with a
 *  scheme, protocol-relative and root-absolute paths stay unresolved. */
export function resolveHtmlAssetPath(from: string, reference: string): string | null {
  const value = reference.trim();
  if (!value || value.startsWith("#") || value.startsWith("/") || value.startsWith("\\") || /^[a-z][a-z0-9+.-]*:/i.test(value)) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(value.split(/[?#]/, 1)[0]);
  } catch {
    return null;
  }
  if (!decoded || decoded.includes("\0") || decoded.includes("\\")) return null;
  const parts = from.split("/").slice(0, -1);
  for (const part of decoded.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (!parts.length) return null;
      parts.pop();
    } else parts.push(part);
  }
  return parts.length ? parts.join("/") : null;
}

/** A static, scriptless copy of an HTML file for the frame of its preview:
 *  parsed inertly, active content removed, relative stylesheets inlined and
 *  relative images embedded, then sanitized under a no-network policy. */
export async function buildHtmlPreviewDocument(
  html: string,
  path: string,
  loadAsset: HtmlPreviewAssetLoader,
  signal?: AbortSignal,
): Promise<string> {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const cache = new Map<string, Promise<HtmlPreviewAsset | null>>();
  const load = (assetPath: string): Promise<HtmlPreviewAsset | null> => {
    let pending = cache.get(assetPath);
    if (!pending) {
      pending = cache.size < MAX_ASSETS ? loadAsset(assetPath).catch(() => null) : Promise.resolve(null);
      cache.set(assetPath, pending);
    }
    return pending;
  };
  const image = async (from: string, reference: string) => {
    const assetPath = resolveHtmlAssetPath(from, reference);
    const asset = assetPath ? await load(assetPath) : null;
    return asset?.kind === "image" ? asset.dataUrl : null;
  };
  const css = (text: string, from: string) => inlineCssUrls(text, from, image);

  // Stylesheets become <style> in document order, before anything is removed.
  for (const link of Array.from(doc.querySelectorAll<HTMLLinkElement>("link[href]"))) {
    if (!/(^|\s)stylesheet(\s|$)/i.test(link.getAttribute("rel") ?? "")) continue;
    const assetPath = resolveHtmlAssetPath(path, link.getAttribute("href") ?? "");
    const asset = assetPath ? await load(assetPath) : null;
    signal?.throwIfAborted();
    if (asset?.kind !== "css" || !assetPath) continue;
    const style = doc.createElement("style");
    const media = link.getAttribute("media");
    if (media) style.setAttribute("media", media);
    style.textContent = await css(asset.text, assetPath);
    link.replaceWith(style);
  }
  doc.querySelectorAll(REMOVED).forEach(element => element.remove());
  for (const style of Array.from(doc.querySelectorAll("style")))
    style.textContent = await css(style.textContent ?? "", path);
  for (const element of Array.from(doc.querySelectorAll<HTMLElement>("[style]"))) {
    const value = element.getAttribute("style") ?? "";
    if (/url\s*\(/i.test(value)) element.setAttribute("style", await css(value, path));
  }
  for (const img of Array.from(doc.querySelectorAll("img"))) {
    const source = img.getAttribute("src") ?? "";
    const dataUrl = /^data:image\//i.test(source) ? source : await image(path, source);
    if (dataUrl) img.setAttribute("src", dataUrl);
    else img.removeAttribute("src");
    img.removeAttribute("srcset");
  }
  signal?.throwIfAborted();
  doc.querySelectorAll("[srcset], [action], [formaction], [ping], [poster], [background]").forEach(element => {
    for (const name of ["srcset", "action", "formaction", "ping", "poster", "background"]) element.removeAttribute(name);
  });

  const clean = DOMPurify.sanitize(doc.documentElement.outerHTML, {
    WHOLE_DOCUMENT: true,
    ADD_TAGS: ["style"],
    FORBID_TAGS: REMOVED.split(", "),
    FORBID_ATTR: ["srcset", "action", "formaction", "ping", "poster", "background"],
  });
  const parsed = new DOMParser().parseFromString(clean, "text/html");
  // No link leads out of the page. One within it still scrolls: the page has the app's base address, so "#x" alone
  // would lead to the app. In a drawing the name can have a namespace (`xlink:href`), and then no selector finds it.
  for (const element of Array.from(parsed.querySelectorAll("*"))) {
    for (const link of Array.from(element.attributes)) {
      if (link.localName !== "href" && link.name !== "xlink:href") continue;
      const value = link.value.trim();
      if (value.startsWith("#")) {
        if (/^(a|area)$/.test(element.localName)) link.value = `about:srcdoc${value}`;
      } else if (!/^(image|feImage)$/.test(element.localName) || !/^data:image\//i.test(value)) element.removeAttributeNode(link);
    }
  }
  const meta = parsed.createElement("meta");
  meta.setAttribute("http-equiv", "Content-Security-Policy");
  meta.setAttribute("content", HTML_PREVIEW_CSP);
  const charset = parsed.createElement("meta");
  charset.setAttribute("charset", "utf-8");
  // An unstyled page reads as a browser draws it; the page's own CSS wins, and one that asks for a dark page gets dark
  // ground and light text together. The white is the frame's: here it would keep the background of the page's body from
  // filling the frame.
  const base = parsed.createElement("style");
  base.textContent = ":where(html){color-scheme:light}";
  parsed.head.prepend(charset, meta, base);
  return `<!doctype html>${parsed.documentElement.outerHTML}`;
}

/** Relative `url()` images become data URLs; any other `url()` and every
 *  `@import` are dropped, and the text can't close its <style> element. */
async function inlineCssUrls(
  text: string,
  from: string,
  image: (from: string, reference: string) => Promise<string | null>,
): Promise<string> {
  const pattern = /url\(\s*(?:"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'|([^)'"\s]*))\s*\)/gi;
  const references = new Map<string, string | null>();
  for (const match of text.matchAll(pattern)) {
    const reference = match[1] ?? match[2] ?? match[3] ?? "";
    if (!references.has(reference))
      references.set(reference, /^data:image\//i.test(reference) ? reference : await image(from, reference));
  }
  return text
    .replace(/@import[^;]*;?/gi, "")
    .replace(pattern, (_whole, double?: string, single?: string, bare?: string) => {
      const dataUrl = references.get(double ?? single ?? bare ?? "");
      return dataUrl ? `url("${dataUrl.replace(/["\\\n]/g, "")}")` : "none";
    })
    // `<` is only valid in CSS strings and comments, where `\3c ` reads the same.
    .replace(/</g, "\\3c ");
}
