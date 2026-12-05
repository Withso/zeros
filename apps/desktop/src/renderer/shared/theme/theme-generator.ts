// Theme generator: ThemeV1 colour inputs → CSS custom-property overrides.
//
// The shipped Dark and Light palettes are the anchors. Each token's role
// (styles/tokens/*.tokens.json) decides what may move: neutrals lean toward
// the base hue in OKLab without changing lightness, accents rotate their hue,
// and status, content and fixed colours never move. Contrast then stretches
// lightness steps around bg1, and a solver nudges text lightness until every
// pairing in styles/policy/contrast-contract.json passes. Whatever still
// fails comes back in `problems` instead of being hidden.
//
// Default inputs return no overrides at all, so today's palette is never
// re-encoded: several tools compare token strings, not colours.

import contract from "../../../../../../styles/policy/contrast-contract.json";
import {
  composite,
  contrastRatio,
  hexToRgb,
  hslCss,
  oklabToRgbUnclamped,
  oklchToRgb,
  quantize,
  relativeLuminance,
  rgbToOklab,
  rgbToOklch,
  sameRgb8,
  type Rgb,
} from "./color-math";
import { appPalettes, type Palette, type ThemeRole } from "./theme-palette";
import { isDefaultPalette, type ThemeAppearance, type ThemeV1 } from "./theme-schema";

export type ThemeColorInput = Pick<ThemeV1, "base" | "accent" | "contrast">;

export interface ThemeProblem {
  kind: "contrast" | "ladder";
  detail: string;
}

export interface GeneratedTheme {
  /** `--token` → CSS colour, only for tokens whose colour changed. */
  vars: Record<string, string>;
  problems: ThemeProblem[];
}

/** Chroma a neutral reaches at full intensity for full-strength roles. Close
 *  to Conductor's 0.025 ceiling: enough to read as a colour, never a wash. */
const MAX_TINT_CHROMA = 0.028;

/** Share of the tint each neutral role takes. Chrome (sidebar, title bar)
 *  carries the colour; work surfaces half; text and inverse fills a trace so
 *  they sit in the same family. */
const TINT_STRENGTH: Partial<Record<ThemeRole, number>> = {
  chrome: 1,
  pane: 0.5,
  elevated: 0.5,
  border: 0.5,
  text: 0.25,
  inverse: 0.25,
};

/** Roles whose lightness the contrast slider stretches around bg1. */
const STEP_ROLES = new Set<ThemeRole>(["chrome", "pane", "elevated", "border"]);
/** Roles the solver may lighten or darken to meet the contract. */
const SOLVABLE_ROLES = new Set<ThemeRole>(["text", "border", "status", "accent", "inverse"]);

/** Surfaces listed from the ground outward; each must stay a visible step
 *  beyond the one before (palette-tokens.test.ts pins the shipped order). */
const ORDER: Record<ThemeAppearance, string[][]> = {
  dark: [["bg1-raised", "bg3", "bg3-hover"], ["bg2", "bg2-hover", "selected-bg"]],
  light: [["bg2", "bg2-hover", "selected-bg"]],
};

interface Work {
  rgb: Rgb;
  alpha?: number;
  role: ThemeRole;
}

type Contract = {
  surfaces: Record<string, string[]>;
  roles: Record<string, { min: number }>;
  pairs: Array<{ role: string; fg: string[]; on: string | string[] }>;
  ladders?: Array<{ tiers: string[]; on: string; minStep: number }>;
};
const CONTRACT = contract as unknown as Contract;

function literalName(palette: Palette, name: string): string {
  let current = name;
  for (let i = 0; i < 16; i += 1) {
    const entry = palette.get(current);
    if (!entry || !("alias" in entry)) return current;
    current = entry.alias;
  }
  return current;
}

function withL(rgb: Rgb, l: number): Rgb {
  const lch = rgbToOklch(rgb);
  return oklchToRgb({ ...lch, l });
}

/** Lean toward `hue` at `strength` × MAX_TINT_CHROMA. White and near-white
 *  give up a little lightness so the tint can show at all. */
function tint(rgb: Rgb, hue: number, strength: number): Rgb {
  const [l, a, b] = rgbToOklab(rgb);
  const rad = (hue * Math.PI) / 180;
  const ta = MAX_TINT_CHROMA * Math.cos(rad);
  const tb = MAX_TINT_CHROMA * Math.sin(rad);
  const na = a + strength * (ta - a);
  const nb = b + strength * (tb - b);
  const fits = (light: number) => oklabToRgbUnclamped(light, na, nb).every((c) => c >= -1e-6 && c <= 1 + 1e-6);
  let light = l;
  for (let step = 0; step < 3 && light > 0.9 && !fits(light); step += 1) light -= 0.005;
  const c = Math.hypot(na, nb);
  let h = (Math.atan2(nb, na) * 180) / Math.PI;
  if (h < 0) h += 360;
  return oklchToRgb({ l: light, c, h });
}

function surfaceList(on: string | string[]): string[] {
  const list = Array.isArray(on) ? on : [on];
  return list.flatMap((ref) => (ref.startsWith("@") ? CONTRACT.surfaces[ref.slice(1)] ?? [] : [ref]));
}

export function generateTheme(
  input: ThemeColorInput,
  appearance: ThemeAppearance,
  palette: Palette = appPalettes()[appearance],
): GeneratedTheme {
  if (isDefaultPalette(input)) return { vars: {}, problems: [] };

  const work = new Map<string, Work>();
  for (const [name, entry] of palette) {
    if ("rgb" in entry) work.set(name, { rgb: entry.rgb, alpha: entry.alpha, role: entry.role });
  }
  const resolve = (name: string): Work | undefined => work.get(literalName(palette, name));
  const rgbOf = (ref: string): Rgb | undefined => {
    const mix = /^([a-z0-9-]+)\/([\d.]+)@([a-z0-9-]+)$/.exec(ref);
    if (mix) {
      const top = resolve(mix[1]);
      const bottom = resolve(mix[3]);
      return top && bottom ? composite(quantize(top.rgb), Number(mix[2]), quantize(bottom.rgb)) : undefined;
    }
    const entry = resolve(ref);
    return entry ? quantize(entry.rgb) : undefined;
  };

  // 1. Tint neutrals toward the base hue.
  const intensity = input.base.intensity / 100;
  if (intensity > 0) {
    for (const entry of work.values()) {
      const strength = TINT_STRENGTH[entry.role];
      if (strength) entry.rgb = tint(entry.rgb, input.base.hue, intensity * strength);
    }
  }

  // 2. Accent: a chosen colour, or the base hue once there is a tint. Every
  //    accent token turns by the same angle, so their lightness ladder holds.
  const accentName = literalName(palette, "accent");
  const accent = work.get(accentName);
  const explicit = input.accent === "auto" ? null : hexToRgb(input.accent);
  if (accent && (explicit || intensity > 0)) {
    const from = rgbToOklch(accent.rgb).h;
    const to = explicit ? rgbToOklch(explicit).h : input.base.hue;
    const turn = to - from;
    for (const entry of work.values()) {
      if (entry.role !== "accent") continue;
      const lch = rgbToOklch(entry.rgb);
      entry.rgb = oklchToRgb({ ...lch, h: (lch.h + turn + 360) % 360 });
    }
    if (explicit) accent.rgb = explicit;
  }

  // 3. Contrast stretches surface and border steps around bg1, and above the
  //    default lifts text away from it. Text never loosens: today's tiers
  //    already sit at the AA floor.
  const delta = input.contrast - 0.5;
  const ground = resolve("bg1");
  if (delta !== 0 && ground) {
    const groundL = rgbToOklab(ground.rgb)[0];
    const lighterText = appearance === "dark";
    for (const [name, entry] of work) {
      if (STEP_ROLES.has(entry.role) && name !== literalName(palette, "bg1")) {
        const l = rgbToOklab(entry.rgb)[0];
        entry.rgb = withL(entry.rgb, groundL + (l - groundL) * (1 + delta * 0.8));
      } else if (entry.role === "text" && delta > 0) {
        const l = rgbToOklab(entry.rgb)[0];
        entry.rgb = withL(entry.rgb, l + (lighterText ? 1 : -1) * delta * 0.16);
      }
    }
  }

  // Keep the surface order the palette relies on (hover between rest and
  // selected, menus above raised cards): small steps can collide after a
  // tint or a lower contrast, so push each later step one 8-bit level out.
  for (const chain of ORDER[appearance]) {
    for (let i = 1; i < chain.length; i += 1) {
      const prev = rgbOf(chain[i - 1]);
      const name = literalName(palette, chain[i]);
      const entry = work.get(name);
      if (!prev || !entry) continue;
      const outward = appearance === "dark" ? 1 : -1;
      const beyond = (rgb: Rgb) => outward * (relativeLuminance(quantize(rgb)) - relativeLuminance(prev)) > 0;
      let l = rgbToOklab(entry.rgb)[0];
      for (let step = 0; step < 40 && !beyond(entry.rgb); step += 1) {
        l += outward * 0.002;
        entry.rgb = withL(entry.rgb, l);
      }
    }
  }

  // 4. Solve: nudge each failing foreground's lightness, away from its
  //    surfaces, by the smallest amount that meets its strictest pairing.
  const needs = new Map<string, Array<{ surface: string; min: number }>>();
  for (const pair of CONTRACT.pairs) {
    const min = CONTRACT.roles[pair.role]?.min ?? 0;
    for (const fg of pair.fg) {
      if (fg.includes("@")) continue;
      const target = literalName(palette, fg);
      const entry = work.get(target);
      if (!entry || !SOLVABLE_ROLES.has(entry.role)) continue;
      for (const surface of surfaceList(pair.on)) {
        const list = needs.get(target) ?? [];
        list.push({ surface, min });
        needs.set(target, list);
      }
    }
  }
  const meets = (rgb: Rgb, list: Array<{ surface: string; min: number }>) =>
    list.every(({ surface, min }) => {
      const bg = rgbOf(surface);
      return !bg || contrastRatio(quantize(rgb), bg) >= min;
    });
  for (const [name, list] of needs) {
    const entry = work.get(name)!;
    if (meets(entry.rgb, list)) continue;
    const surfaces = list.map(({ surface }) => rgbOf(surface)).filter((rgb): rgb is Rgb => !!rgb);
    const meanSurface = surfaces.reduce((sum, rgb) => sum + relativeLuminance(rgb), 0) / Math.max(1, surfaces.length);
    const up = relativeLuminance(entry.rgb) >= meanSurface;
    const start = rgbToOklab(entry.rgb)[0];
    // Away from the surfaces first; if even the extreme cannot meet the
    // pairing (white marks on a light chosen accent), flip to the other side.
    for (const end of up ? [1, 0] : [0, 1]) {
      if (!meets(withL(entry.rgb, end), list)) continue;
      let lo = 0;
      let hi = 1;
      for (let i = 0; i < 20; i += 1) {
        const mid = (lo + hi) / 2;
        if (meets(withL(entry.rgb, start + (end - start) * mid), list)) hi = mid;
        else lo = mid;
      }
      entry.rgb = withL(entry.rgb, start + (end - start) * hi);
      break;
    }
  }

  // Ladders: walk up from the quietest tier and push each louder tier away
  // from the surface until it clears the step over the tier below.
  for (const ladder of CONTRACT.ladders ?? []) {
    const bg = rgbOf(ladder.on);
    if (!bg) continue;
    for (let i = ladder.tiers.length - 1; i >= 1; i -= 1) {
      const lower = rgbOf(ladder.tiers[i]);
      const name = literalName(palette, ladder.tiers[i - 1]);
      const upper = work.get(name);
      if (!lower || !upper || !SOLVABLE_ROLES.has(upper.role)) continue;
      const need = contrastRatio(lower, bg) * ladder.minStep;
      const clears = (rgb: Rgb) => contrastRatio(quantize(rgb), bg) >= need;
      if (clears(upper.rgb)) continue;
      const start = rgbToOklab(upper.rgb)[0];
      const end = relativeLuminance(upper.rgb) >= relativeLuminance(bg) ? 1 : 0;
      if (!clears(withL(upper.rgb, end))) continue;
      let lo = 0;
      let hi = 1;
      for (let step = 0; step < 20; step += 1) {
        const mid = (lo + hi) / 2;
        if (clears(withL(upper.rgb, start + (end - start) * mid))) hi = mid;
        else lo = mid;
      }
      upper.rgb = withL(upper.rgb, start + (end - start) * hi);
    }
  }

  // 5. Report what still fails.
  const problems: ThemeProblem[] = [];
  for (const pair of CONTRACT.pairs) {
    const min = CONTRACT.roles[pair.role]?.min ?? 0;
    for (const fg of pair.fg) {
      const fgRgb = rgbOf(fg);
      for (const surface of surfaceList(pair.on)) {
        const bg = rgbOf(surface);
        if (!fgRgb || !bg) continue;
        const ratio = contrastRatio(fgRgb, bg);
        if (ratio < min) {
          problems.push({ kind: "contrast", detail: `${fg} on ${surface} is ${ratio.toFixed(2)}:1, needs ${min}:1 (${pair.role})` });
        }
      }
    }
  }
  for (const ladder of CONTRACT.ladders ?? []) {
    const bg = rgbOf(ladder.on);
    if (!bg) continue;
    const ratios = ladder.tiers.map((tier) => {
      const rgb = rgbOf(tier);
      return rgb ? contrastRatio(rgb, bg) : NaN;
    });
    for (let i = 1; i < ratios.length; i += 1) {
      const step = ratios[i - 1] / ratios[i];
      if (!(step >= ladder.minStep)) {
        problems.push({ kind: "ladder", detail: `${ladder.tiers[i - 1]} → ${ladder.tiers[i]} on ${ladder.on} steps ${step.toFixed(2)}×, needs ${ladder.minStep}×` });
      }
    }
  }

  const vars: Record<string, string> = {};
  for (const [name, entry] of work) {
    const original = palette.get(name);
    if (original && "rgb" in original && sameRgb8(original.rgb, entry.rgb)) continue;
    vars[`--${name}`] = hslCss(quantize(entry.rgb), entry.alpha);
  }
  return { vars, problems };
}
