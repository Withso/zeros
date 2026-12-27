// The owner's messages take their Bot's colour. Whatever colour the Bot has,
// the text has to stay readable on it in both themes.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { contrastRatio, declarations, extractBlock } from "../../../../../../../scripts/design-system/token-palette.mjs";
import { AVATAR_COLORS } from "../avatar";

const css = readFileSync("styles/semantic-tokens.css", "utf8");
type Rgb = [number, number, number];

const linear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const encoded = (c: number) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);

/** sRGB hex to the chroma and hue of OKLCH (CSS Color 4). */
function chromaAndHue(hex: string): { c: number; h: number } {
  const [r, g, b] = [1, 3, 5].map((at) => linear(parseInt(hex.slice(at, at + 2), 16) / 255)) as Rgb;
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const x = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const y = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  return { c: Math.hypot(x, y), h: Math.atan2(y, x) };
}

/** OKLCH to sRGB, each channel clamped as the browser paints it. */
function toRgb(lightness: number, c: number, h: number): Rgb {
  const a = c * Math.cos(h), b = c * Math.sin(h);
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ].map((channel) => encoded(Math.min(1, Math.max(0, channel)))) as Rgb;
}

function painted(theme: Map<string, string>, token: string, hex: string) {
  const value = theme.get(token);
  const parts = value?.match(/^oklch\(from var\(--bot-color\) ([\d.]+) calc\(c \* ([\d.]+)\) h\)$/);
  if (!parts) throw new Error(`--${token} is not derived from the Bot's colour: ${value}`);
  const { c, h } = chromaAndHue(hex);
  return toRgb(Number(parts[1]), c * Number(parts[2]), h);
}

describe("the owner's messages in the Bot's colour", () => {
  const themes = {
    dark: declarations(extractBlock(css, "[data-bot-color]")),
    light: declarations(extractBlock(css, '[data-theme="light"] [data-bot-color]')),
  };

  it.each(Object.entries(themes))("stays readable with every Bot colour in %s", (_name, theme) => {
    for (const hex of AVATAR_COLORS) {
      const bubble = painted(theme, "bot-message-bg", hex), text = painted(theme, "bot-message-fg", hex);
      expect(contrastRatio(text, bubble), hex).toBeGreaterThanOrEqual(5.5);
    }
  });
});
