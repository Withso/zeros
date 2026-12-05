// Colour conversions for the app theme generator: sRGB, HSL, OKLab/OKLCH,
// gamut mapping and WCAG 2.x contrast. Pure functions, no DOM.
//
// OKLab matrices are Björn Ottosson's published reference
// (https://bottosson.github.io/posts/oklab/). Contrast and the 8-bit
// quantization match scripts/design-system/token-palette.mjs, which the
// contrast contract test uses, so a value that passes here passes there.

export type Rgb = readonly [number, number, number];
export interface Oklch { l: number; c: number; h: number }

const toLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const fromLinear = (c: number) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);

export function hslToRgb(h: number, s: number, l: number): Rgb {
  const sat = s / 100;
  const light = l / 100;
  const k = (n: number) => (n + h / 30) % 12;
  const a = sat * Math.min(light, 1 - light);
  const f = (n: number) => light - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return [f(0), f(8), f(4)];
}

/** HSL with h in degrees and s, l in percent. Achromatic colours report h 0. */
export function rgbToHsl([r, g, b]: Rgb): [number, number, number] {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (d === 0) return [0, 0, l * 100];
  const s = d / (1 - Math.abs(2 * l - 1));
  let h: number;
  if (max === r) h = ((g - b) / d) % 6;
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  h *= 60;
  if (h < 0) h += 360;
  return [h, s * 100, l * 100];
}

export function rgbToOklab([r, g, b]: Rgb): [number, number, number] {
  const lr = toLinear(r);
  const lg = toLinear(g);
  const lb = toLinear(b);
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

/** Unclamped sRGB; channels outside 0–1 mean the colour is out of gamut. */
export function oklabToRgbUnclamped(L: number, a: number, b: number): Rgb {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    fromLinear(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    fromLinear(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    fromLinear(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
  ];
}

export function rgbToOklch(rgb: Rgb): Oklch {
  const [l, a, b] = rgbToOklab(rgb);
  const c = Math.hypot(a, b);
  let h = (Math.atan2(b, a) * 180) / Math.PI;
  if (h < 0) h += 360;
  return { l, c, h };
}

const EPSILON = 1e-6;
const inGamut = (rgb: Rgb) => rgb.every((c) => c >= -EPSILON && c <= 1 + EPSILON);

/** OKLCH to sRGB, keeping lightness and hue and lowering chroma until the
 *  colour fits sRGB (the CSS Color 4 approach without the deltaE shortcut). */
export function oklchToRgb({ l, c, h }: Oklch): Rgb {
  const light = Math.min(1, Math.max(0, l));
  const rad = (h * Math.PI) / 180;
  const at = (chroma: number) => oklabToRgbUnclamped(light, chroma * Math.cos(rad), chroma * Math.sin(rad));
  let rgb = at(c);
  if (!inGamut(rgb)) {
    let lo = 0;
    let hi = c;
    for (let i = 0; i < 24; i += 1) {
      const mid = (lo + hi) / 2;
      if (inGamut(at(mid))) lo = mid;
      else hi = mid;
    }
    rgb = at(lo);
  }
  return rgb.map((v) => Math.min(1, Math.max(0, v))) as unknown as Rgb;
}

export const quantize = (rgb: Rgb): Rgb => rgb.map((c) => Math.round(c * 255) / 255) as unknown as Rgb;

export function relativeLuminance([r, g, b]: Rgb): number {
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

export function contrastRatio(a: Rgb, b: Rgb): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** Source-over in encoded sRGB, the way the browser paints a translucent fill. */
export function composite(top: Rgb, alpha: number, bottom: Rgb): Rgb {
  return quantize(top.map((c, i) => alpha * c + (1 - alpha) * bottom[i]) as unknown as Rgb);
}

const round = (value: number, places: number) => {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
};

/** The CSS literal the token build would emit for this colour. */
export function hslCss(rgb: Rgb, alpha?: number): string {
  const [h, s, l] = rgbToHsl(rgb);
  const body = `${round(h, 3)} ${round(s, 3)}% ${round(l, 3)}%`;
  // check:ui ignore-next -- the generator's output format: token values written onto <html>, the same literal form styles/zeros-tokens.css uses.
  return alpha === undefined ? `hsl(${body})` : `hsl(${body} / ${round(alpha, 4)})`;
}

export function hexToRgb(hex: string): Rgb | null {
  const match = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex.trim());
  if (!match) return null;
  const digits = match[1].length === 3 ? [...match[1]].map((d) => d + d).join("") : match[1];
  return [0, 2, 4].map((i) => parseInt(digits.slice(i, i + 2), 16) / 255) as unknown as Rgb;
}

export const sameRgb8 = (a: Rgb, b: Rgb) => a.every((c, i) => Math.round(c * 255) === Math.round(b[i] * 255));
