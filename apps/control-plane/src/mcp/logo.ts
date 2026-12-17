// A logo a person chose for a Zeros MCP server (migration 0329). The desktop
// draws the picked image into a small PNG first, so only a PNG data URL is
// kept: never SVG, which can carry script, and never a remote address. The
// desktop applies the same rule (apps/desktop/shared/mcp-custom-logo.ts).

/** The longest data URL kept: a 64 px PNG is a few KB. */
export const MCP_LOGO_MAX_CHARS = 32_768;
/** The widest and tallest PNG kept, in pixels. */
export const MCP_LOGO_MAX_SIDE = 256;

const DATA_URL = /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/;
const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** Whether `value` is a logo that may be kept: a base64 PNG data URL within
 * the size limit whose header is a PNG's, at most MCP_LOGO_MAX_SIDE square. */
export function isMcpLogo(value: unknown): value is string {
  if (typeof value !== "string" || value.length > MCP_LOGO_MAX_CHARS || !DATA_URL.test(value)) return false;
  const bytes = Buffer.from(value.slice(value.indexOf(",") + 1), "base64");
  if (bytes.length < 24 || SIGNATURE.some((byte, index) => bytes[index] !== byte)) return false;
  if (bytes.toString("latin1", 12, 16) !== "IHDR") return false;
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
  return width >= 1 && height >= 1 && width <= MCP_LOGO_MAX_SIDE && height <= MCP_LOGO_MAX_SIDE;
}
