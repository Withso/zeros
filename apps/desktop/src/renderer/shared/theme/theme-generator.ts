// Theme generator: ThemeV1 colour inputs → CSS custom-property overrides.
//
// The shipped Dark and Light palettes are the anchors. Each token's role
// (styles/tokens/*.tokens.json) decides what may move: neutrals lean toward
// the base hue in OKLab without changing lightness, accents rotate their hue,
// status colours keep their hue, and content and fixed colours never move.
// Contrast then stretches lightness steps around bg1, and a solver nudges the
// lightness of text, border, status and accent colours until every pairing in
// styles/policy/contrast-contract.json passes (listed in `adjusted`).
// Whatever still fails comes back in `problems` instead of being hidden.
//
// Default inputs return no overrides at all, so today's palette is never
// re-encoded: several tools compare token strings, not colours.

import contract from "../../../../../../styles/policy/contrast-contract.json";
import {
  composite,
  contrastRatio,
  hexToRgb,
  hslCss,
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
  /** Tokens the solver had to move to stay readable (a chosen accent too
   *  light for its marks, status text on a tinted fill), for the UI to say so. */
  adjusted: string[];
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

/** Below this OKLCH chroma a chosen accent counts as grey. */
const GREY_ACCENT_CHROMA = 0.02;

/** Intensity (0–1) at which an auto accent has fully turned to the base hue. */
const AUTO_ACCENT_FULL = 0.25;

/** OKLCH hues where an accent reads as mustard or olive (decided with Arun,
 *  2026-12-05). An auto accent there takes amber or green, whichever is
 *  closer; the base tint keeps the exact hue. */
const OLIVE_BAND = { from: 75, to: 125, amber: 65, green: 140 };

/** Light surfaces show a tint far more than dark ones, so Light eases the
 *  slider: low settings stay as they are and 100 paints what 60 used to
 *  (decided with Arun, 2026-12-05). Takes and returns 0–1. */
const LIGHT_TINT_EASE = 0.4;

export function tintStrength(intensity: number, appearance: ThemeAppearance): number {
  return appearance === "light" ? intensity - LIGHT_TINT_EASE * intensity * intensity : intensity;
}

/** An accent may take a red, yellow or green hue, but must not read as that
 *  status colour (decided with Arun, 2026-12-05). Each status keeps a zone
 *  this many OKLCH degrees either side of its Dark and Light hues; an accent
 *  inside moves to the zone's near edge, so both modes land on the same hue. */
const STATUS_HUE_GAP = 20;
/** `side` splits each zone: below it the accent leaves by the low edge.
 *  Yellow always leaves toward amber, because the other way is olive. */
const STATUS_HUES = [
  { token: "red-text", side: 24 },
  { token: "yellow-text", side: 180 },
  { token: "green-text", side: 150 },
];

const hueDelta = (a: number, b: number) => ((a - b + 540) % 360) - 180;

interface StatusZone { lo: number; hi: number; side: number }
let statusZones: StatusZone[] | null = null;

function zonesFromShippedPalettes(): StatusZone[] {
  const palettes = appPalettes();
  return STATUS_HUES.flatMap(({ token, side }) => {
    const hues = (["dark", "light"] as const).flatMap((mode) => {
      const entry = palettes[mode].get(token);
      return entry && "rgb" in entry ? [rgbToOklch(entry.rgb).h] : [];
    });
    if (hues.length === 0) return [];
    const offsets = hues.map((h) => hueDelta(h, hues[0]));
    return [{
      lo: (hues[0] + Math.min(...offsets) - STATUS_HUE_GAP + 360) % 360,
      hi: (hues[0] + Math.max(...offsets) + STATUS_HUE_GAP + 360) % 360,
      side,
    }];
  });
}

function clearOfStatus(hue: number): number {
  statusZones ??= zonesFromShippedPalettes();
  for (const zone of statusZones) {
    if (hueDelta(hue, zone.lo) <= 0 || hueDelta(zone.hi, hue) <= 0) continue;
    return hueDelta(hue, zone.side) < 0 ? zone.lo : zone.hi;
  }
  return hue;
}

function autoAccentHue(hue: number): number {
  if (hue <= OLIVE_BAND.from || hue >= OLIVE_BAND.to) return hue;
  return hue - OLIVE_BAND.amber <= OLIVE_BAND.green - hue ? OLIVE_BAND.amber : OLIVE_BAND.green;
}

/** Roles whose lightness the contrast slider stretches around bg1. At
 *  contrast 0 steps keep 1 − STEP_STRETCH / 2 of their shipped size. */
const STEP_ROLES = new Set<ThemeRole>(["chrome", "pane", "elevated", "border"]);
const STEP_STRETCH = 0.6;
/** Roles the solver may lighten or darken to meet the contract. */
const SOLVABLE_ROLES = new Set<ThemeRole>(["text", "border", "status", "accent", "inverse"]);

/** Surfaces listed from the ground outward; each must keep at least half of
 *  its shipped lightness step over the one before (palette-tokens.test.ts
 *  pins the shipped order). */
const ORDER: Record<ThemeAppearance, string[][]> = {
  dark: [
    ["bg1-raised", "bg3", "bg3-hover"],
    ["bg2", "bg2-hover", "selected-bg"],
    ["bg1", "bg1-hover"],
    ["nav-bg", "nav-bg-hover"],
  ],
  light: [
    ["bg1", "bg1-raised", "bg2", "bg2-hover", "selected-bg"],
    ["bg1", "bg1-hover"],
    ["nav-bg", "nav-bg-hover"],
  ],
};

/** OKLab lightness Light surfaces give up at full tint so a tint can show on
 *  white at all; one offset per strength keeps their steps intact. */
const LIGHT_TINT_DROP = 0.015;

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

const gamutChroma = (l: number, h: number) => rgbToOklch(oklchToRgb({ l, c: 0.4, h })).c;

/** Like withL, but keeps the colour's share of the most chroma sRGB allows.
 *  A light accent sits at the gamut edge with little chroma; darkened at
 *  constant chroma it turns brown, at constant share it stays a deep amber. */
function withLVivid(rgb: Rgb, l: number): Rgb {
  const lch = rgbToOklch(rgb);
  const room = gamutChroma(lch.l, lch.h);
  const share = room > 0 ? Math.min(1, lch.c / room) : 0;
  // A yellow-green darkened is olive, so it takes the auto accent's way out.
  const h = l < lch.l && share > 0.2 ? clearOfStatus(autoAccentHue(lch.h)) : lch.h;
  return oklchToRgb({ l, c: share * gamutChroma(l, h), h });
}

/** Lean toward `hue` at `strength` × MAX_TINT_CHROMA. Light surfaces near
 *  white also drop a strength-scaled lightness so the tint can show; gamut
 *  mapping clips whatever chroma still does not fit. */
function tint(rgb: Rgb, hue: number, strength: number, appearance: ThemeAppearance): Rgb {
  const [l, a, b] = rgbToOklab(rgb);
  const rad = (hue * Math.PI) / 180;
  const ta = MAX_TINT_CHROMA * Math.cos(rad);
  const tb = MAX_TINT_CHROMA * Math.sin(rad);
  const na = a + strength * (ta - a);
  const nb = b + strength * (tb - b);
  const nearWhite = Math.min(1, Math.max(0, (l - 0.85) / 0.1));
  const light = appearance === "light" ? l - LIGHT_TINT_DROP * strength * nearWhite * nearWhite * (3 - 2 * nearWhite) : l;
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
  if (isDefaultPalette(input)) return { vars: {}, problems: [], adjusted: [] };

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
      if (strength) entry.rgb = tint(entry.rgb, input.base.hue, tintStrength(intensity, appearance) * strength, appearance);
    }
  }

  // 2. Accent: a chosen colour, or the base hue as the tint grows (fully
  //    turned from AUTO_ACCENT_FULL intensity, easing in, so a faint tint never swings
  //    the accent). Every accent token turns by the same angle, the short
  //    way round, so their lightness ladder holds.
  const accentName = literalName(palette, "accent");
  const accent = work.get(accentName);
  const explicit = input.accent === "auto" ? null : hexToRgb(input.accent);
  if (accent && (explicit || intensity > 0)) {
    const from = rgbToOklch(accent.rgb).h;
    const to = explicit ? rgbToOklch(explicit).h : autoAccentHue(input.base.hue);
    const shortest = hueDelta(to, from);
    const eased = explicit ? shortest : shortest * Math.min(1, intensity / AUTO_ACCENT_FULL) ** 2;
    // Cleared on the hue the accent actually lands on, so a faint tint that
    // stops part way round never parks it on a status colour either.
    const landed = (from + eased + 360) % 360;
    const cleared = clearOfStatus(landed);
    const turn = eased + hueDelta(cleared, landed);
    // A grey or black chosen accent has no meaningful hue: the family goes
    // as grey as the choice instead of turning to an arbitrary angle.
    const greyCap = explicit && rgbToOklch(explicit).c < GREY_ACCENT_CHROMA ? rgbToOklch(explicit).c : null;
    for (const entry of work.values()) {
      if (entry.role !== "accent") continue;
      const lch = rgbToOklch(entry.rgb);
      entry.rgb = greyCap === null
        ? oklchToRgb({ ...lch, h: (lch.h + turn + 360) % 360 })
        : oklchToRgb({ ...lch, c: Math.min(lch.c, greyCap) });
    }
    if (explicit) accent.rgb = cleared === landed || greyCap !== null ? explicit : oklchToRgb({ ...rgbToOklch(explicit), h: cleared });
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
        entry.rgb = withL(entry.rgb, groundL + (l - groundL) * (1 + delta * STEP_STRETCH));
      } else if (entry.role === "text" && delta > 0) {
        const l = rgbToOklab(entry.rgb)[0];
        entry.rgb = withL(entry.rgb, l + (lighterText ? 1 : -1) * delta * 0.16);
      }
    }
  }

  // Keep the surface order the palette relies on (rest → hover → selected,
  // raised → menus): steps can shrink or collide after a tint or a lower
  // contrast, so each later step keeps at least half its shipped L step.
  const outward = appearance === "dark" ? 1 : -1;
  const shippedL = (name: string) => {
    const entry = palette.get(literalName(palette, name));
    return entry && "rgb" in entry ? rgbToOklab(entry.rgb)[0] : undefined;
  };
  for (const chain of ORDER[appearance]) {
    for (let i = 1; i < chain.length; i += 1) {
      const prev = resolve(chain[i - 1]);
      const name = literalName(palette, chain[i]);
      const entry = work.get(name);
      const before = shippedL(chain[i - 1]);
      const after = shippedL(chain[i]);
      if (!prev || !entry || before === undefined || after === undefined || name === literalName(palette, chain[i - 1])) continue;
      const shippedStep = outward * (after - before);
      if (shippedStep <= 0) continue;
      // Half the shipped step, but never under ~1 8-bit level.
      const minStep = Math.max(shippedStep / 2, 0.004);
      const prevL = rgbToOklab(prev.rgb)[0];
      if (outward * (rgbToOklab(entry.rgb)[0] - prevL) < minStep) {
        entry.rgb = withL(entry.rgb, prevL + outward * minStep);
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
  const adjusted = new Set<string>();
  // A fix for one token can change a surface another pairing reads (accent is
  // both a mark colour and a fill), so solve until nothing moves.
  for (let pass = 0; pass < 3; pass += 1) {
    let moved = false;
    for (const [name, list] of needs) {
      const entry = work.get(name)!;
      if (meets(entry.rgb, list)) continue;
      const surfaces = list.map(({ surface }) => rgbOf(surface)).filter((rgb): rgb is Rgb => !!rgb);
      const meanSurface = surfaces.reduce((sum, rgb) => sum + relativeLuminance(rgb), 0) / Math.max(1, surfaces.length);
      const up = relativeLuminance(entry.rgb) >= meanSurface;
      const start = rgbToOklab(entry.rgb)[0];
      const relight = entry.role === "accent" ? withLVivid : withL;
      // Away from the surfaces by the smallest amount. If even the extreme
      // cannot meet the pairing (white marks on a light chosen accent), flip
      // to a decisive near-black or near-white instead of a muddy middle.
      if (meets(relight(entry.rgb, up ? 1 : 0), list)) {
        const end = up ? 1 : 0;
        let lo = 0;
        let hi = 1;
        for (let i = 0; i < 20; i += 1) {
          const mid = (lo + hi) / 2;
          if (meets(relight(entry.rgb, start + (end - start) * mid), list)) hi = mid;
          else lo = mid;
        }
        entry.rgb = relight(entry.rgb, start + (end - start) * hi);
      } else {
        const flip = [up ? 0.2 : 0.96, up ? 0 : 1].map((l) => relight(entry.rgb, l)).find((rgb) => meets(rgb, list));
        if (!flip) continue;
        entry.rgb = flip;
      }
      adjusted.add(name);
      moved = true;
    }
    if (!moved) break;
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
      adjusted.add(name);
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
  if (explicit && accent && !sameRgb8(accent.rgb, explicit)) adjusted.add(accentName);
  return { vars, problems, adjusted: [...adjusted].sort() };
}

/** Resolved colours of a few tokens under a theme, for pictures of it (the
 *  Appearance page's tiles): generated where the theme moves them, today's
 *  palette elsewhere, so a tile never inherits the theme the app has on. */
export function previewColors<N extends string>(
  input: ThemeColorInput,
  appearance: ThemeAppearance,
  names: readonly N[],
): Record<N, string> {
  const palette = appPalettes()[appearance];
  const { vars } = generateTheme(input, appearance, palette);
  const out = {} as Record<N, string>;
  for (const name of names) {
    const literal = literalName(palette, name);
    const entry = palette.get(literal);
    out[name] = vars[`--${literal}`] ?? (entry && "rgb" in entry ? hslCss(quantize(entry.rgb), entry.alpha) : "");
  }
  return out;
}
