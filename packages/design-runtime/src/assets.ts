import path from "node:path";
import { resolveDesignLocalReference } from "@zeros/design-web";
export const MAX_ASSET_BYTES = 10 * 1024 * 1024;
export const MAX_ASSET_PREVIEW_BYTES = 512 * 1024;
export const MAX_ASSET_PREVIEW_TOTAL_BYTES = 4 * 1024 * 1024;
export const DESIGN_ASSET_MIME_TYPES = Object.freeze<Record<string, string>>({
  ".avif": "image/avif",
  ".gif": "image/gif",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
});
/** Font files CSS `url()` references can embed, as in @font-face `src`. They
 * are not images: the Assets panel and uploads keep to the map above. */
export const DESIGN_FONT_MIME_TYPES = Object.freeze<Record<string, string>>({
  ".otf": "font/otf",
  ".ttf": "font/ttf",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
});

export function safeLocalReference(
  directory: string,
  reference: string,
  sourceFile = "",
): string | null {
  const local = resolveDesignLocalReference(reference, sourceFile);
  if (!local) return null;
  const resolved = path.resolve(directory, local);
  return resolved.startsWith(`${path.resolve(directory)}${path.sep}`)
    ? resolved
    : null;
}
