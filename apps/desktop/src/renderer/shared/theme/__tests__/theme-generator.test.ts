import { describe, expect, it } from "vitest";

import {
  contrastRatio as paletteContrast,
  evaluateContract,
  evaluateLadders,
  hslToRgb as paletteHslToRgb,
  readThemes,
  resolveRgb,
} from "../../../../../../../scripts/design-system/token-palette.mjs";
import contract from "../../../../../../../styles/policy/contrast-contract.json";
import {
  contrastRatio,
  hexToRgb,
  hslToRgb,
  oklchToRgb,
  quantize,
  relativeLuminance,
  rgbToHsl,
  rgbToOklch,
  type Rgb,
} from "../color-math";
import { DEFAULT_CODE_THEME_PALETTES } from "../default-code-theme";
import { generateTheme, type ThemeColorInput } from "../theme-generator";
import { appPalettes } from "../theme-palette";
import { DEFAULT_THEME, parseTheme, type ThemeAppearance } from "../theme-schema";

const shipped = readThemes();
const MODES: ThemeAppearance[] = ["dark", "light"];

/** The shipped token map with the generator's overrides applied, in the shape
 *  the contrast-contract test reads. */
function themed(mode: ThemeAppearance, vars: Record<string, string>): Map<string, string> {
  const map = new Map(shipped[mode]);
  for (const [name, value] of Object.entries(vars)) map.set(name.slice(2), value);
  return map;
}

const lum = (map: Map<string, string>, name: string) => {
  const [r, g, b] = resolveRgb(map, name);
  return relativeLuminance([r, g, b]);
};

const SWEEP: ThemeColorInput[] = [];
for (let hue = 0; hue < 360; hue += 30) {
  for (const intensity of [0, 25, 50, 75, 100]) {
    for (const contrast of [0, 0.5, 1]) {
      // check:ui ignore-next -- test inputs: chosen accents and sample colours, not UI colour.
      for (const accent of ["auto", "#e5484d", "#30a46c", "#ffb224"] as const) {
        SWEEP.push({ base: { hue, intensity }, accent: accent as ThemeColorInput["accent"], contrast });
      }
    }
  }
}

describe("theme palette anchors", () => {
  it("matches the shipped CSS for every literal colour token, to the 8-bit channel", () => {
    for (const mode of MODES) {
      for (const [name, entry] of appPalettes()[mode]) {
        if (!("rgb" in entry)) continue;
        expect(quantize(entry.rgb), `${mode} --${name}`).toEqual(resolveRgb(shipped[mode], name));
      }
    }
  });
});

describe("colour maths", () => {
  it("agrees with the contrast contract's HSL and contrast maths", () => {
    for (const [h, s, l] of [[0, 0, 7.843], [213.5, 78.9, 68.4], [36, 20, 95.098], [267, 80, 59]]) {
      expect(hslToRgb(h, s, l)).toEqual(paletteHslToRgb(h, s, l));
      const fg = hslToRgb(h, s, l);
      const bg = hslToRgb(0, 0, 13);
      expect(contrastRatio(fg, bg)).toBeCloseTo(paletteContrast([...fg], [...bg]), 12);
    }
  });

  it("round-trips sRGB through OKLCH and HSL", () => {
    // check:ui ignore-next -- test inputs: chosen accents and sample colours, not UI colour.
    for (const hex of ["#141414", "#ffffff", "#61a6fa", "#e853ff", "#2f6feb", "#c11f1f"]) {
      const rgb = hexToRgb(hex)!;
      expect(quantize(oklchToRgb(rgbToOklch(rgb)))).toEqual(quantize(rgb));
      const [h, s, l] = rgbToHsl(rgb);
      expect(quantize(hslToRgb(h, s, l))).toEqual(quantize(rgb));
    }
  });

  it("keeps lightness and hue while mapping an out-of-gamut colour into sRGB", () => {
    const rgb = oklchToRgb({ l: 0.7, c: 0.4, h: 150 });
    expect(rgb.every((c) => c >= 0 && c <= 1)).toBe(true);
    const back = rgbToOklch(rgb);
    expect(back.l).toBeCloseTo(0.7, 2);
    expect(back.h).toBeCloseTo(150, 0);
  });
});

describe("theme generator", () => {
  it("returns no overrides for the default look, whatever the hue", () => {
    for (const mode of MODES) {
      for (const hue of [0, 120, 250, 359]) {
        expect(generateTheme({ base: { hue, intensity: 0 }, accent: "auto", contrast: 0.5 }, mode)).toEqual({
          vars: {},
          problems: [],
        });
      }
    }
  });

  it("tints chrome at full strength, panes at half, and leaves status and content colours alone", () => {
    const { vars } = generateTheme({ base: { hue: 250, intensity: 100 }, accent: "auto", contrast: 0.5 }, "dark");
    const chroma = (name: string) => rgbToOklch(resolveRgb(themed("dark", vars), name) as Rgb);
    expect(chroma("nav-bg").c).toBeGreaterThan(0.02);
    expect(chroma("nav-bg").h).toBeCloseTo(250, -1);
    expect(chroma("bg1").c).toBeGreaterThan(0.008);
    expect(chroma("bg1").c).toBeLessThan(chroma("nav-bg").c);
    expect(chroma("accent").h).toBeCloseTo(250, -1);
    for (const name of ["red-text", "green-text", "diff-addition", "scrim", "red-solid-fg", "blue-500"]) {
      expect(vars[`--${name}`], name).toBeUndefined();
    }
  });

  it("uses a chosen accent exactly", () => {
    // check:ui ignore-next -- test inputs: chosen accents and sample colours, not UI colour.
    const { vars } = generateTheme({ base: { hue: 0, intensity: 0 }, accent: "#30a46c", contrast: 0.5 }, "dark");
    // check:ui ignore-next -- test inputs: chosen accents and sample colours, not UI colour.
    expect(resolveRgb(themed("dark", vars), "accent")).toEqual(quantize(hexToRgb("#30a46c")!));
  });

  it("meets the whole contrast contract and both ladders across the hue, intensity, contrast and accent sweep", () => {
    const failures: string[] = [];
    for (const input of SWEEP) {
      const label = `hue ${input.base.hue} intensity ${input.base.intensity} contrast ${input.contrast} accent ${input.accent}`;
      const generated = { dark: generateTheme(input, "dark"), light: generateTheme(input, "light") };
      for (const mode of MODES) {
        for (const problem of generated[mode].problems) failures.push(`${mode} ${label}: generator reported ${problem.detail}`);
      }
      const themes = { dark: themed("dark", generated.dark.vars), light: themed("light", generated.light.vars) };
      for (const r of evaluateContract(contract, themes)) {
        if (!r.pass) failures.push(`${r.theme} ${label}: ${r.fg} on ${r.surface} ${r.ratio.toFixed(2)}:1 < ${r.min}`);
      }
      for (const r of evaluateLadders(contract, themes)) {
        if (!r.pass) failures.push(`${r.theme} ${label}: ${r.upper} → ${r.lower} on ${r.on} ${r.step.toFixed(2)}× < ${r.minStep}`);
      }
      if (failures.length > 20) break;
    }
    expect(failures.slice(0, 20)).toEqual([]);
  });

  it("keeps the surface order the palette tests pin, across the sweep", () => {
    const failures: string[] = [];
    for (const input of SWEEP) {
      const dark = themed("dark", generateTheme(input, "dark").vars);
      const light = themed("light", generateTheme(input, "light").vars);
      const label = `hue ${input.base.hue} intensity ${input.base.intensity} contrast ${input.contrast}`;
      if (!(lum(dark, "bg3") > lum(dark, "bg1-raised"))) failures.push(`${label}: dark bg3 must sit above bg1-raised`);
      if (!(lum(dark, "bg3-hover") > lum(dark, "bg3"))) failures.push(`${label}: dark bg3-hover must sit above bg3`);
      if (!(lum(dark, "bg2") < lum(dark, "bg2-hover") && lum(dark, "bg2-hover") < lum(dark, "selected-bg"))) {
        failures.push(`${label}: dark hover must sit between bg2 and selected-bg`);
      }
      if (!(lum(light, "bg2") > lum(light, "bg2-hover") && lum(light, "bg2-hover") > lum(light, "selected-bg"))) {
        failures.push(`${label}: light hover must sit between bg2 and selected-bg`);
      }
    }
    expect(failures.slice(0, 20)).toEqual([]);
  });

  it("keeps syntax colours as readable on a tinted editor background as on today's", () => {
    for (const mode of MODES) {
      const syntax = DEFAULT_CODE_THEME_PALETTES[mode];
      const today = resolveRgb(shipped[mode], "bg1") as Rgb;
      for (const hue of [0, 60, 120, 180, 250, 300]) {
        const bg = resolveRgb(themed(mode, generateTheme({ base: { hue, intensity: 100 }, accent: "auto", contrast: 0.5 }, mode).vars), "bg1") as Rgb;
        for (const [role, hex] of Object.entries(syntax)) {
          if (role === "bg") continue;
          const fg = hexToRgb(hex)!;
          expect(contrastRatio(fg, bg), `${mode} ${role} on hue ${hue}`).toBeGreaterThan(contrastRatio(fg, today) * 0.92);
        }
      }
    }
  });

  it("emits literals the token tools can read", () => {
    // check:ui ignore-next -- test inputs: chosen accents and sample colours, not UI colour.
    const { vars } = generateTheme({ base: { hue: 40, intensity: 80 }, accent: "#ffb224", contrast: 1 }, "light");
    expect(Object.keys(vars).length).toBeGreaterThan(10);
    for (const value of Object.values(vars)) expect(value).toMatch(/^hsl\([\d.]+ [\d.]+% [\d.]+%( \/ [\d.]+)?\)$/);
  });
});

describe("theme data", () => {
  it("fills defaults and clamps out-of-range values with notes", () => {
    expect(parseTheme({}).theme).toEqual(DEFAULT_THEME);
    const { theme, notes } = parseTheme({ base: { hue: -30, intensity: 140 }, contrast: 3, accent: "blue", mode: "sepia" });
    expect(theme.base).toEqual({ hue: 330, intensity: 100 });
    expect(theme.contrast).toBe(1);
    expect(theme.accent).toBe("auto");
    expect(theme.mode).toBe(DEFAULT_THEME.mode);
    expect(notes.length).toBe(4);
  });

  it("never throws on hostile input", () => {
    for (const input of [null, 7, "x", [], { base: "x", fonts: 3, backdrop: { glass: null } }]) {
      expect(() => parseTheme(input)).not.toThrow();
    }
  });
});
