// A logo a person chose for an MCP server (Cust-MCP-Add-flows #2, "You can
// change it."). Customize draws the picked image into a small PNG first, so
// only a PNG data URL is kept: never SVG, which can carry script, and never a
// remote address. The Mac engine keeps it in zeros.db (`mcp_servers.logo_json`
// as `{ "src": … }`); the control plane applies the same rule to Myself and
// organization servers (apps/control-plane/src/mcp/logo.ts).

/** The longest data URL kept: a 64 px PNG is a few KB. */
export const MCP_CUSTOM_LOGO_MAX_CHARS = 32_768;
/** The widest and tallest PNG kept, in pixels. */
export const MCP_CUSTOM_LOGO_MAX_SIDE = 256;

const DATA_URL = /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/;
const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** Whether `value` is a logo that may be kept and shown: a base64 PNG data URL
 * within the size limit whose header is a PNG's, at most 256 px a side. */
export function isMcpCustomLogo(value: unknown): value is string {
  if (typeof value !== "string" || value.length > MCP_CUSTOM_LOGO_MAX_CHARS || !DATA_URL.test(value)) return false;
  let header: string;
  try {
    // 32 base64 characters hold the first 24 bytes: the signature and the IHDR size.
    header = atob(value.slice(value.indexOf(",") + 1, value.indexOf(",") + 33));
  } catch {
    return false;
  }
  if (header.length < 24 || SIGNATURE.some((byte, index) => header.charCodeAt(index) !== byte) || header.slice(12, 16) !== "IHDR") return false;
  const word = (at: number) => ((header.charCodeAt(at) << 24) | (header.charCodeAt(at + 1) << 16) | (header.charCodeAt(at + 2) << 8) | header.charCodeAt(at + 3)) >>> 0;
  const width = word(16), height = word(20);
  return width >= 1 && height >= 1 && width <= MCP_CUSTOM_LOGO_MAX_SIDE && height <= MCP_CUSTOM_LOGO_MAX_SIDE;
}

/** The chosen logo in a stored `logo_json` value, or null when there is none or it isn't one. */
export function mcpCustomLogoOf(stored: unknown): string | null {
  if (!stored || typeof stored !== "object") return null;
  const src = (stored as { src?: unknown }).src;
  return isMcpCustomLogo(src) ? src : null;
}
