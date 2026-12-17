import { describe, expect, it, vi } from "vitest";

import { MCP_LOGO_FILE_MAX_BYTES, MCP_LOGO_SIDE, mcpLogoFileProblem, mcpLogoFromFile, sniffMcpLogoFile, type McpLogoFileDeps } from "../customize/mcp-logo-file";
import { pngLogo } from "./mcp-custom-logo-fixture";

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const file = (bytes: number[] | string, name = "logo.png", type = "image/png") => new File([typeof bytes === "string" ? bytes : new Uint8Array(bytes)], name, { type });

function deps(image = { width: 128, height: 64 }, drawn = pngLogo()) {
  const close = vi.fn();
  const draw = vi.fn((_image: unknown, _side: number) => drawn);
  const value: McpLogoFileDeps<{ width: number; height: number; close: () => void }> = { decode: vi.fn(async () => ({ ...image, close })), draw };
  return { value, draw, close };
}

describe("a picked logo file", () => {
  it("draws a raster image into a 64 px PNG", async () => {
    const { value, draw, close } = deps();
    await expect(mcpLogoFromFile(file(PNG), value)).resolves.toBe(pngLogo());
    expect(draw).toHaveBeenCalledWith(expect.objectContaining({ width: 128, height: 64 }), MCP_LOGO_SIDE);
    expect(close).toHaveBeenCalled();
    await expect(mcpLogoFromFile(file([0xff, 0xd8, 0xff, 0xe0], "logo.jpg", "image/jpeg"), deps().value)).resolves.toBe(pngLogo());
  });

  it("refuses SVG by its type, its name or its bytes, and never decodes it", async () => {
    const svg = "<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>";
    for (const picked of [file(svg, "logo.svg", "image/svg+xml"), file(svg, "logo.svg", ""), file(`\uFEFF  ${svg}`, "logo.png", "image/png")]) {
      const { value } = deps();
      await expect(mcpLogoFromFile(picked, value)).rejects.toThrow("SVG logos aren’t supported");
      expect(value.decode).not.toHaveBeenCalled();
    }
  });

  it("refuses other files, empty and large files before reading them", async () => {
    expect(mcpLogoFileProblem({ name: "a.pdf", type: "application/pdf", size: 10 })).toBe("Use a PNG, JPEG, WebP or GIF image.");
    expect(mcpLogoFileProblem({ name: "a.png", type: "image/png", size: 0 })).toBe("That file is empty.");
    expect(mcpLogoFileProblem({ name: "a.png", type: "image/png", size: MCP_LOGO_FILE_MAX_BYTES + 1 })).toBe("Use an image under 5 MB.");
    const { value } = deps();
    await expect(mcpLogoFromFile(file("plain text", "a.png", ""), value)).rejects.toThrow("Use a PNG, JPEG, WebP or GIF image.");
    expect(value.decode).not.toHaveBeenCalled();
  });

  it("refuses images too small, too large or too detailed, and ones that don't decode", async () => {
    await expect(mcpLogoFromFile(file(PNG), deps({ width: 8, height: 64 }).value)).rejects.toThrow("at least 16 pixels");
    await expect(mcpLogoFromFile(file(PNG), deps({ width: 9000, height: 64 }).value)).rejects.toThrow("at most 8192 pixels");
    await expect(mcpLogoFromFile(file(PNG), deps(undefined, pngLogo(64, 64, 40_000)).value)).rejects.toThrow("too detailed");
    const broken = deps();
    broken.value.decode = async () => { throw new Error("decode"); };
    await expect(mcpLogoFromFile(file(PNG), broken.value)).rejects.toThrow("couldn’t be read");
  });

  it("knows each raster by its signature", () => {
    expect(sniffMcpLogoFile(new Uint8Array(PNG))).toBe("png");
    expect(sniffMcpLogoFile(new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]))).toBe("gif");
    expect(sniffMcpLogoFile(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]))).toBe("webp");
    expect(sniffMcpLogoFile(new TextEncoder().encode("<?xml version='1.0'?><svg/>"))).toBe("svg");
  });
});
