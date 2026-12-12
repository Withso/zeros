import { safeToolImageSource } from "@zeros/protocol/tool-artwork";

/** An icon a server reports in its `initialize` result (`serverInfo.icons`,
 * MCP 2025-11). Presentation only: the renderer still fetches an https icon
 * through the main process and shows it as a bounded data URL. */
export interface McpServerIcon {
  src: string;
  theme?: "light" | "dark";
}

const MAX_ICONS = 4;
/** All of one server's icons together, so gateway status reads stay small. */
const MAX_TOTAL_CHARS = 32 * 1024;

/** The usable icons from a server's reported implementation, or undefined.
 * Only anonymous https URLs and approved image data URLs pass. */
export function reportedServerIcons(implementation: unknown): McpServerIcon[] | undefined {
  if (!implementation || typeof implementation !== "object") return undefined;
  const icons = (implementation as { icons?: unknown }).icons;
  if (!Array.isArray(icons)) return undefined;
  const usable: McpServerIcon[] = [];
  let total = 0;
  for (const value of icons.slice(0, 16)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const icon = value as { src?: unknown; theme?: unknown };
    const src = safeToolImageSource(icon.src);
    if (!src || total + src.length > MAX_TOTAL_CHARS) continue;
    total += src.length;
    usable.push({ src, ...(icon.theme === "light" || icon.theme === "dark" ? { theme: icon.theme } : {}) });
    if (usable.length === MAX_ICONS) break;
  }
  return usable.length ? usable : undefined;
}
