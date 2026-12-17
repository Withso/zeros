// ──────────────────────────────────────────────────────────
// Customize: a picked image becomes an MCP server's logo
// ──────────────────────────────────────────────────────────
//
// "You can change it." (Cust-MCP-Add-flows #2) opens a file picker. The
// picked file is checked here first (a raster image by its own bytes, never
// SVG, which can carry script; at most 5 MB and 16 to 8192 px a side), then
// drawn, centred and whole, into a 64 px PNG. Only that PNG leaves the
// renderer: Zeros keeps it in zeros.db for This computer servers and in the
// control plane for Myself and organization servers (isMcpCustomLogo).

import { isMcpCustomLogo } from "../../../../../shared/mcp-custom-logo";

export const MCP_LOGO_FILE_ACCEPT = "image/png,image/jpeg,image/webp,image/gif";
export const MCP_LOGO_FILE_MAX_BYTES = 5 * 1024 * 1024;
export const MCP_LOGO_FILE_MIN_SIDE = 16;
export const MCP_LOGO_FILE_MAX_SIDE = 8192;
/** The stored logo's side: sharp at the list's 28 px tile on a 2x display. */
export const MCP_LOGO_SIDE = 64;

const UNSUPPORTED = "Use a PNG, JPEG, WebP or GIF image.";

export interface McpLogoImage {
  width: number;
  height: number;
  close?: () => void;
}

export interface McpLogoFileDeps<T extends McpLogoImage = McpLogoImage> {
  /** The file as a decoded image; throws when it isn't one. */
  decode: (file: Blob) => Promise<T>;
  /** `image` drawn whole and centred in a transparent square of `side` px, as a PNG data URL. */
  draw: (image: T, side: number) => string;
}

/** What a picked file's first bytes say it is. */
export function sniffMcpLogoFile(bytes: Uint8Array): "png" | "jpeg" | "gif" | "webp" | "svg" | null {
  const at = (offset: number, ...values: number[]) => values.every((value, index) => bytes[offset + index] === value);
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "png";
  if (at(0, 0xff, 0xd8, 0xff)) return "jpeg";
  if (at(0, 0x47, 0x49, 0x46, 0x38)) return "gif";
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return "webp";
  // Text that opens with markup (after a BOM or spaces): SVG or XML, never drawn.
  const text = new TextDecoder().decode(bytes).replace(/^\uFEFF/, "").trimStart();
  return text.startsWith("<") ? "svg" : null;
}

/** Why a picked file can't be a logo, before it is read; null when it may be. */
export function mcpLogoFileProblem(file: { name: string; type: string; size: number }): string | null {
  if (file.type === "image/svg+xml" || /\.svgz?$/i.test(file.name)) return `SVG logos aren’t supported. ${UNSUPPORTED}`;
  if (file.type && !MCP_LOGO_FILE_ACCEPT.split(",").includes(file.type)) return UNSUPPORTED;
  if (file.size === 0) return "That file is empty.";
  if (file.size > MCP_LOGO_FILE_MAX_BYTES) return "Use an image under 5 MB.";
  return null;
}

/** The logo a picked file makes: a 64 px PNG data URL. Throws an error to
 * show the person when the file can't be one. */
export async function mcpLogoFromFile<T extends McpLogoImage>(file: File, deps: McpLogoFileDeps<T>): Promise<string> {
  const problem = mcpLogoFileProblem(file);
  if (problem) throw new Error(problem);
  const kind = sniffMcpLogoFile(new Uint8Array(await file.slice(0, 32).arrayBuffer()));
  if (kind === "svg") throw new Error(`SVG logos aren’t supported. ${UNSUPPORTED}`);
  if (!kind) throw new Error(UNSUPPORTED);
  let image: T;
  try { image = await deps.decode(file); }
  catch { throw new Error("That image couldn’t be read. Try another file."); }
  try {
    if (image.width < MCP_LOGO_FILE_MIN_SIDE || image.height < MCP_LOGO_FILE_MIN_SIDE) throw new Error("Use an image at least 16 pixels on each side.");
    if (image.width > MCP_LOGO_FILE_MAX_SIDE || image.height > MCP_LOGO_FILE_MAX_SIDE) throw new Error("Use an image at most 8192 pixels on each side.");
    const logo = deps.draw(image, MCP_LOGO_SIDE);
    if (!isMcpCustomLogo(logo)) throw new Error("That image is too detailed for a logo. Try a simpler one.");
    return logo;
  } finally {
    image.close?.();
  }
}

/** The browser's decoder and canvas. */
export const MCP_LOGO_FILE_DEPS: McpLogoFileDeps<ImageBitmap> = {
  decode: (file) => createImageBitmap(file),
  draw: (image, side) => {
    const canvas = document.createElement("canvas");
    canvas.width = side;
    canvas.height = side;
    const context = canvas.getContext("2d");
    if (!context) return "";
    const scale = Math.min(side / image.width, side / image.height);
    const width = image.width * scale, height = image.height * scale;
    context.imageSmoothingQuality = "high";
    context.drawImage(image, (side - width) / 2, (side - height) / 2, width, height);
    return canvas.toDataURL("image/png");
  },
};
