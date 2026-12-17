import { describe, expect, it } from "vitest";

import { isMcpCustomLogo, MCP_CUSTOM_LOGO_MAX_CHARS, mcpCustomLogoOf } from "../../../../../shared/mcp-custom-logo";
import { pngLogo } from "./mcp-custom-logo-fixture";

describe("isMcpCustomLogo", () => {
  it("keeps a small PNG data URL", () => {
    expect(isMcpCustomLogo(pngLogo())).toBe(true);
    expect(isMcpCustomLogo(pngLogo(1, 256))).toBe(true);
  });

  it("refuses SVG, other types, addresses and non-PNG bytes", () => {
    expect(isMcpCustomLogo(`data:image/svg+xml;base64,${btoa("<svg xmlns='http://www.w3.org/2000/svg'/>")}`)).toBe(false);
    expect(isMcpCustomLogo(pngLogo().replace("image/png", "image/webp"))).toBe(false);
    expect(isMcpCustomLogo("https://example.com/logo.png")).toBe(false);
    expect(isMcpCustomLogo(`data:image/png;base64,${btoa("<svg onload='x'/>".padEnd(32, " "))}`)).toBe(false);
    expect(isMcpCustomLogo(undefined)).toBe(false);
  });

  it("refuses images over the size and dimension limits", () => {
    expect(isMcpCustomLogo(pngLogo(257, 64))).toBe(false);
    expect(isMcpCustomLogo(pngLogo(64, 0))).toBe(false);
    const large = pngLogo(64, 64, MCP_CUSTOM_LOGO_MAX_CHARS);
    expect(large.length).toBeGreaterThan(MCP_CUSTOM_LOGO_MAX_CHARS);
    expect(isMcpCustomLogo(large)).toBe(false);
  });

  it("reads a stored logo_json value", () => {
    expect(mcpCustomLogoOf({ src: pngLogo() })).toBe(pngLogo());
    expect(mcpCustomLogoOf({ src: "https://example.com/a.png" })).toBeNull();
    expect(mcpCustomLogoOf(null)).toBeNull();
    expect(mcpCustomLogoOf("x")).toBeNull();
  });
});
