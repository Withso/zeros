import { describe, expect, it } from "vitest";
import { reportedServerIcons } from "../server-icons";

describe("reportedServerIcons", () => {
  it("keeps anonymous https and approved data icons with their theme", () => {
    expect(reportedServerIcons({
      name: "x",
      icons: [
        { src: "https://example.com/a.png", theme: "light", sizes: ["48x48"] },
        { src: "data:image/png;base64,AAAA" },
        { src: "https://example.com/b.png", theme: "sepia" },
      ],
    })).toEqual([
      { src: "https://example.com/a.png", theme: "light" },
      { src: "data:image/png;base64,AAAA" },
      { src: "https://example.com/b.png" },
    ]);
  });

  it("drops unsafe sources and malformed entries", () => {
    expect(reportedServerIcons({
      icons: [
        null, "https://example.com/a.png", { src: 42 },
        { src: "http://example.com/a.png" },
        { src: "https://user:pass@example.com/a.png" },
        { src: "https://localhost/a.png" },
        { src: "https://10.0.0.1/a.png" },
        { src: "javascript:alert(1)" },
        { src: "data:text/html;base64,AAAA" },
      ],
    })).toBeUndefined();
  });

  it("bounds the list and tolerates a missing implementation", () => {
    const icons = Array.from({ length: 20 }, (_, index) => ({ src: `https://example.com/${index}.png` }));
    expect(reportedServerIcons({ icons })).toHaveLength(4);
    expect(reportedServerIcons(undefined)).toBeUndefined();
    expect(reportedServerIcons({ icons: "nope" })).toBeUndefined();
  });

  it("keeps one server's icons under 32 KB together", () => {
    const big = `data:image/png;base64,${"A".repeat(20_000)}`;
    const icons = reportedServerIcons({ icons: [{ src: big }, { src: big }, { src: "https://example.com/a.png" }] });
    expect(icons?.map((icon) => icon.src.length)).toEqual([big.length, "https://example.com/a.png".length]);
  });
});
