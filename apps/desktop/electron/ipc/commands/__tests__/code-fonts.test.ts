import { expect, it } from "vitest";
import { listCodeFonts, selectCodeFonts } from "../code-fonts";

it("bounds the sorted list while retaining the selected family", () => {
  const fonts = Array.from({ length: 300 }, (_, i) => "Mono " + i);
  const choices = selectCodeFonts([...fonts, "Zed", ".Hidden", "Geist Mono", "Mono 0", "A;{}", 1], "Zed");
  expect(choices).toHaveLength(257);
  expect(choices[0]).toBe("Mono 0");
  expect(choices.at(-1)).toBe("Zed");
  expect(new Set(choices).size).toBe(choices.length);
});

it.skipIf(process.platform !== "darwin")("reads fixed-width families from AppKit", async () => {
  const families = await listCodeFonts();
  expect(families).toEqual(expect.arrayContaining(["Menlo", "Monaco"]));
  expect(families).not.toContain("Helvetica");
  expect(families).not.toContain("Apple Color Emoji");
  expect(families.some(name => name.startsWith("."))).toBe(false);
}, 20_000);
