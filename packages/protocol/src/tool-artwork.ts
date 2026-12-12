/** Tool-supplied artwork is presentation only, never a trusted status badge. */
export interface ToolArtwork {
  icon: string;
  iconDark?: string;
  name?: string;
}

const QUOTES = "\"'";
const isSpace = (char: string | undefined) => char !== undefined && /\s/.test(char);

/** Whether every CSS `url(…)` in `svg` names a fragment (`url(#id)`) or is
 * empty. One pass, linear in the input, because the SVG comes from a tool or
 * server. */
function onlyFragmentUrls(svg: string): boolean {
  const word = /url/gi;
  for (let found = word.exec(svg); found; found = word.exec(svg)) {
    let index = found.index + 3;
    while (isSpace(svg[index])) index++;
    if (svg[index] !== "(") continue;
    let start = ++index;
    while (isSpace(svg[index])) index++;
    if (svg[index] !== undefined && QUOTES.includes(svg[index]!)) start = ++index;
    while (isSpace(svg[index])) index++;
    const first = svg[index];
    if (first === "#") continue;
    const ended = first === undefined || first === ")" || QUOTES.includes(first);
    if (!ended || index > start) return false;
  }
  return true;
}

/** Render only as an image, never inline markup. Allow approved image data or anonymous HTTPS; reject credentials, IP literals, and local hostnames. */
export function safeToolImageSource(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  if (value.length <= 96 * 1024) {
    if (
      /^data:image\/(?:png|jpeg|webp|gif|x-icon);base64,[A-Za-z0-9+/]+={0,2}$/.test(
        value,
      )
    )
      return value;
    if (/^data:image\/svg\+xml;base64,[A-Za-z0-9+/]+={0,2}$/.test(value)) {
      try {
        const svg = atob(value.slice(value.indexOf(",") + 1));
        if (
          !/^\s*(?:<\?xml[^>]*>\s*)?<svg\b/i.test(svg) ||
          /<!|<\?xml-stylesheet|<(?:script|foreignObject|iframe|object|embed|animate\w*|set)\b|\son[a-z]+\s*=|@import\b|image-set\s*\(/i.test(
            svg,
          )
        )
          return;
        if (
          [
            ...svg.matchAll(/\b(?:href|xlink:href)\s*=\s*["']([^"']*)["']/gi),
          ].some((match) => !match[1]?.trim().startsWith("#"))
        )
          return;
        if (!onlyFragmentUrls(svg)) return;
        return value;
      } catch {
        return;
      }
    }
  }
  if (value.length > 8192) return;
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      (url.port && url.port !== "443")
    )
      return;
    if (
      !host.includes(".") ||
      /^[\d.]+$/.test(host) ||
      host.includes(":") ||
      /(?:^|\.)(?:localhost|local|internal|test|invalid)$/.test(host)
    )
      return;
    return url.href;
  } catch {
    /* no usable image */
  }
}
