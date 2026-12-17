import { crc32 } from "node:zlib";
import { describe, expect, it } from "vitest";
import { isMcpLogo, MCP_LOGO_MAX_CHARS } from "./logo.js";

/** A PNG's signature and header chunk for `width` × `height`, then `extra` bytes. */
function pngDataUrl(width: number, height: number, extra = 0): string {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 6, 0, 0, 0], 8);
  const chunk = Buffer.concat([Buffer.from("IHDR", "latin1"), header]);
  const length = Buffer.alloc(4); length.writeUInt32BE(13);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(chunk));
  const bytes = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), length, chunk, crc, Buffer.alloc(extra)]);
  return `data:image/png;base64,${bytes.toString("base64")}`;
}

describe("isMcpLogo", () => {
  it("keeps a small PNG data URL", () => {
    expect(isMcpLogo(pngDataUrl(64, 64))).toBe(true);
    expect(isMcpLogo(pngDataUrl(1, 256))).toBe(true);
  });

  it("refuses SVG, other image types and addresses", () => {
    const svg = `data:image/svg+xml;base64,${Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>").toString("base64")}`;
    expect(isMcpLogo(svg)).toBe(false);
    expect(isMcpLogo(pngDataUrl(64, 64).replace("image/png", "image/webp"))).toBe(false);
    expect(isMcpLogo("https://example.com/logo.png")).toBe(false);
    expect(isMcpLogo(null)).toBe(false);
  });

  it("refuses bytes that are not a PNG under a PNG label", () => {
    expect(isMcpLogo(`data:image/png;base64,${Buffer.from("<svg onload='x'/>".padEnd(32, " ")).toString("base64")}`)).toBe(false);
  });

  it("refuses images over the size and dimension limits", () => {
    expect(isMcpLogo(pngDataUrl(257, 64))).toBe(false);
    expect(isMcpLogo(pngDataUrl(64, 0))).toBe(false);
    const large = pngDataUrl(64, 64, MCP_LOGO_MAX_CHARS);
    expect(large.length).toBeGreaterThan(MCP_LOGO_MAX_CHARS);
    expect(isMcpLogo(large)).toBe(false);
  });
});
