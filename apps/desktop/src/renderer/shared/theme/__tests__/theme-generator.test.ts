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
import { generateTheme, tintStrength, type ThemeColorInput } from "../theme-generator";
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
          adjusted: [],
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

  it("eases the Light tint so 100 paints what 60 used to, and low settings barely change", () => {
    expect(tintStrength(1, "light")).toBeCloseTo(0.6, 5);
    expect(tintStrength(0.2, "light")).toBeGreaterThan(0.18);
    for (const x of [0, 0.3, 1]) expect(tintStrength(x, "dark")).toBe(x);
    const navChroma = (intensity: number) =>
      rgbToOklch(resolveRgb(themed("light", generateTheme({ base: { hue: 220, intensity }, accent: "auto", contrast: 0.5 }, "light").vars), "nav-bg") as Rgb).c;
    let last = 0;
    for (const intensity of [10, 30, 50, 70, 90, 100]) {
      const c = navChroma(intensity);
      expect(c, String(intensity)).toBeGreaterThan(last);
      last = c;
    }
  });

  it("moves an auto accent out of the olive band to amber or green, whichever is closer", () => {
    const accentOf = (hue: number, mode: ThemeAppearance) =>
      generateTheme({ base: { hue, intensity: 100 }, accent: "auto", contrast: 0.5 }, mode).vars["--accent"];
    for (const mode of MODES) {
      for (const hue of [76, 90, 102]) expect(accentOf(hue, mode), `${mode} ${hue}`).toBe(accentOf(65, mode));
      for (const hue of [103, 110, 124]) expect(accentOf(hue, mode), `${mode} ${hue}`).toBe(accentOf(140, mode));
      expect(accentOf(125, mode)).not.toBe(accentOf(140, mode));
    }

    // The base tint itself still follows the hue exactly.
    const nav = (hue: number) =>
      generateTheme({ base: { hue, intensity: 100 }, accent: "auto", contrast: 0.5 }, "dark").vars["--nav-bg"];
    expect(nav(90)).not.toBe(nav(65));
  });

  it("uses a chosen accent exactly where it is readable, and says when it had to move it", () => {
    // check:ui ignore-next -- test inputs: chosen accents and sample colours, not UI colour.
    const light = generateTheme({ base: { hue: 0, intensity: 0 }, accent: "#ffb224", contrast: 0.5 }, "light");
    expect(light.adjusted).toContain("accent");
    expect(light.problems).toEqual([]);
    // check:ui ignore-next -- test inputs: chosen accents and sample colours, not UI colour.
    const { vars } = generateTheme({ base: { hue: 0, intensity: 0 }, accent: "#12a594", contrast: 0.5 }, "dark");
    // check:ui ignore-next -- test inputs: chosen accents and sample colours, not UI colour.
    expect(resolveRgb(themed("dark", vars), "accent")).toEqual(quantize(hexToRgb("#12a594")!));
  });

  it("keeps a darkened chosen accent vivid instead of turning it brown", () => {
    // check:ui ignore-next -- test input: a light chosen accent, not UI colour.
    const { vars } = generateTheme({ base: { hue: 0, intensity: 0 }, accent: "#ffc53d", contrast: 0.5 }, "light");
    const accent = rgbToOklch(resolveRgb(themed("light", vars), "accent") as Rgb);
    const gamutMax = rgbToOklch(oklchToRgb({ l: accent.l, c: 0.4, h: accent.h })).c;
    expect(accent.c / gamutMax).toBeGreaterThan(0.9);
  });

  it("keeps every accent a visible step away from the red, yellow and green status hues", () => {
    const hueGap = (a: number, b: number) => Math.abs(((a - b + 540) % 360) - 180);
    const failures: string[] = [];
    for (const mode of MODES) {
      const palette = appPalettes()[mode];
      const statusHue = (name: string) => {
        const entry = palette.get(name);
        return entry && "rgb" in entry ? rgbToOklch(entry.rgb).h : NaN;
      };
      const status = ["red-text", "yellow-text", "green-text"].map(statusHue);
      const inputs: ThemeColorInput[] = [];
      for (let hue = 0; hue < 360; hue += 3) {
        for (const intensity of [10, 20, 100]) inputs.push({ base: { hue, intensity }, accent: "auto", contrast: 0.5 });
      }
      // check:ui ignore-next -- test inputs: chosen accents near each status colour, not UI colour.
      for (const accent of ["#e5484d", "#30a46c", "#f5d90a", "#ffb224"] as const) {
        inputs.push({ base: { hue: 0, intensity: 0 }, accent, contrast: 0.5 });
      }
      for (const input of inputs) {
        const { vars } = generateTheme(input, mode);
        const accentHue = rgbToOklch(resolveRgb(themed(mode, vars), "accent") as Rgb).h;
        for (const [i, s] of status.entries()) {
          if (hueGap(accentHue, s) < 15) failures.push(`${mode} hue ${input.base.hue} @${input.base.intensity} ${input.accent}: accent ${accentHue.toFixed(1)} vs status ${i} ${s.toFixed(1)}`);
        }
      }
    }
    expect(failures.slice(0, 12)).toEqual([]);
    // Both modes move it the same way, so Moss (hue 150) keeps one accent family.
    const mossAccent = (mode: ThemeAppearance) =>
      rgbToOklch(resolveRgb(themed(mode, generateTheme({ base: { hue: 150, intensity: 45 }, accent: "auto", contrast: 0.5 }, mode).vars), "accent") as Rgb).h;
    expect(hueGap(mossAccent("dark"), mossAccent("light"))).toBeLessThan(10);
    // A custom yellow lands on the same amber in both modes, and a darkened
    // yellow-green turns green, never olive.
    // check:ui ignore-next -- test inputs: chosen accents, not UI colour.
    for (const [accent, modes] of [["#e5c84d", MODES], ["#b5d334", ["light"]]] as const) {
      const hues = modes.map((mode) => rgbToOklch(resolveRgb(themed(mode, generateTheme({ base: { hue: 0, intensity: 0 }, accent, contrast: 0.5 }, mode).vars), "accent") as Rgb).h);
      for (const h of hues) expect(h > 75 && h < 125, `${accent} → ${h.toFixed(1)}`).toBe(false);
    }
    // A yellow accent moves toward amber, never toward olive.
    for (const mode of MODES) {
      // check:ui ignore-next -- test input: a chosen accent equal to status yellow, not UI colour.
      const { vars } = generateTheme({ base: { hue: 0, intensity: 0 }, accent: "#ffc53d", contrast: 0.5 }, mode);
      expect(rgbToOklch(resolveRgb(themed(mode, vars), "accent") as Rgb).h, mode).toBeLessThan(75);
    }
    // check:ui ignore-next -- test input: a chosen accent equal to status red, not UI colour.
    expect(generateTheme({ base: { hue: 0, intensity: 0 }, accent: "#e5484d", contrast: 0.5 }, "dark").adjusted).toContain("accent");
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
      if (!(lum(light, "bg1") > lum(light, "bg1-raised") && lum(light, "bg1-raised") > lum(light, "bg2"))) {
        failures.push(`${label}: light raised must sit between bg1 and bg2`);
      }
      for (const [map, mode] of [[dark, "dark"], [light, "light"]] as const) {
        for (const [rest, hover] of [["bg1", "bg1-hover"], ["nav-bg", "nav-bg-hover"]]) {
          const outward = mode === "dark" ? 1 : -1;
          if (!(outward * (lum(map, hover) - lum(map, rest)) > 0)) failures.push(`${label}: ${mode} ${hover} must step beyond ${rest}`);
        }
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

  it("greys the accent family for a grey chosen accent instead of turning it", () => {
    for (const mode of MODES) {
      // check:ui ignore-next -- test input: a grey chosen accent.
      const { vars } = generateTheme({ base: { hue: 0, intensity: 0 }, accent: "#777777", contrast: 0.5 }, mode);
      const map = themed(mode, vars);
      for (const name of ["accent-text", "accent-bg", "accent-on-bg"]) {
        expect(rgbToOklch(resolveRgb(map, name) as Rgb).c, `${mode} ${name}`).toBeLessThan(0.025);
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

const ROLES = new Map(
  (["dark", "light"] as const).flatMap((mode) => [...appPalettes()[mode]].map(([name, entry]) => [`${mode}:${name}`, entry] as const)),
);

describe("theme generator guarantees across the sweep", () => {
  it("writes only literal tokens, never moves content or fixed colours, and keeps status hues", () => {
    const failures: string[] = [];
    for (const mode of MODES) {
      for (const input of SWEEP) {
        for (const [name, value] of Object.entries(generateTheme(input, mode).vars)) {
          const entry = ROLES.get(`${mode}:${name.slice(2)}`);
          if (!entry) failures.push(`${mode} ${name} is not a colour token`);
          else if (!("rgb" in entry)) failures.push(`${mode} ${name} is an alias`);
          else if (entry.role === "content" || entry.role === "fixed") failures.push(`${mode} ${name} (${entry.role}) moved`);
          else if (entry.role === "status" && rgbToOklch(entry.rgb).c > 0.03) {
            const [h, sat, l] = value.match(/[\d.]+/g)!.map(Number);
            const turned = Math.abs(((rgbToOklch(hslToRgb(h, sat, l)).h - rgbToOklch(entry.rgb).h + 540) % 360) - 180);
            if (turned > 6) failures.push(`${mode} ${name} hue turned ${turned.toFixed(1)}°`);
          }
        }
        if (failures.length > 20) break;
      }
    }
    expect(failures.slice(0, 20)).toEqual([]);
  });

  it("changes nothing visibly between intensity 0 and 1", () => {
    for (const mode of MODES) {
      for (let hue = 0; hue < 360; hue += 30) {
        const { vars } = generateTheme({ base: { hue, intensity: 1 }, accent: "auto", contrast: 0.5 }, mode);
        const map = themed(mode, vars);
        for (const name of Object.keys(vars)) {
          const before = resolveRgb(shipped[mode], name.slice(2));
          const after = resolveRgb(map, name.slice(2));
          const levels = Math.max(...before.map((c, i) => Math.abs(c - after[i]) * 255));
          expect(levels, `${mode} hue ${hue} ${name}`).toBeLessThanOrEqual(3);
        }
      }
    }
  });

  it("keeps decorative separators and washes at least half as visible as today", () => {
    const failures: string[] = [];
    const watched: Array<[string, string]> = [
      ["border1", "bg1"], ["border2", "bg1"], ["border2", "bg2"], ["bg1-hover", "bg1"],
      ["scrollbar-thumb", "bg1"], ["nav-bg-hover", "nav-bg"], ["bg1-raised", "bg1"],
    ];
    for (const mode of MODES) {
      for (const input of SWEEP) {
        const map = themed(mode, generateTheme(input, mode).vars);
        for (const [fg, bg] of watched) {
          const today = paletteContrast(resolveRgb(shipped[mode], fg), resolveRgb(shipped[mode], bg));
          const now = paletteContrast(resolveRgb(map, fg), resolveRgb(map, bg));
          if (now < 1 + (today - 1) * 0.5) {
            failures.push(`${mode} hue ${input.base.hue} intensity ${input.base.intensity} contrast ${input.contrast}: ${fg} on ${bg} ${now.toFixed(3)} vs ${today.toFixed(3)}`);
          }
        }
        if (failures.length > 20) break;
      }
    }
    expect(failures.slice(0, 20)).toEqual([]);
  });
});
