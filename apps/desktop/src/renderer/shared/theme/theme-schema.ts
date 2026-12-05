// Theme data, version 1: the small, JSON-safe description of a look that the
// generator (theme-generator.ts) turns into token values. Agents and the
// Appearance page will both write this shape, so the parser never throws on
// user or agent input: it clamps, fills defaults and lists what it changed.

import { hexToRgb } from "./color-math";

export type ThemeAppearance = "dark" | "light";
export type ThemeBackdropKind = "desktop" | "color" | "image" | "generated";
export type ThemeColorVision = "default" | "protanopia" | "deuteranopia" | "tritanopia";

export interface ThemeV1 {
  v: 1;
  name: string;
  mode: "system" | ThemeAppearance;
  /** The base colour every neutral is tinted toward. Intensity 0 is today's
   *  neutral palette whatever the hue. */
  base: { hue: number; intensity: number };
  /** "auto" follows the base hue once intensity is above 0. */
  accent: "auto" | `#${string}`;
  /** 0.5 is today's palette; above it widens text and surface steps, below
   *  it softens borders and surface steps but never text. */
  contrast: number;
  backdrop: { kind: ThemeBackdropKind; glass: { tint: number } };
  transparency: "on" | "off";
  colorVision: ThemeColorVision;
  fonts: { ui: string; code: string; codeSize: number };
}

export const DEFAULT_THEME: Readonly<ThemeV1> = Object.freeze<ThemeV1>({
  v: 1,
  name: "Zeros",
  mode: "system",
  base: { hue: 250, intensity: 0 },
  accent: "auto",
  contrast: 0.5,
  backdrop: { kind: "desktop", glass: { tint: 0.6 } },
  transparency: "on",
  colorVision: "default",
  fonts: { ui: "system", code: "system", codeSize: 12 },
});

export interface ThemeParseResult {
  theme: ThemeV1;
  /** Human-readable notes about values that were clamped or replaced. */
  notes: string[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function pick<T extends string>(value: unknown, allowed: readonly T[], fallback: T, field: string, notes: string[]): T {
  if (value === undefined) return fallback;
  if (typeof value === "string" && (allowed as readonly string[]).includes(value)) return value as T;
  notes.push(`${field}: expected one of ${allowed.join(", ")}`);
  return fallback;
}

function num(value: unknown, min: number, max: number, fallback: number, field: string, notes: string[]): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    notes.push(`${field}: expected a number`);
    return fallback;
  }
  if (value < min || value > max) notes.push(`${field}: clamped to ${min}–${max}`);
  return Math.min(max, Math.max(min, value));
}

/** Normalize any input into a complete ThemeV1. Hue wraps; everything else
 *  clamps. Unknown keys are ignored. */
export function parseTheme(input: unknown): ThemeParseResult {
  const notes: string[] = [];
  const raw = isRecord(input) ? input : {};
  if (!isRecord(input)) notes.push("theme: expected an object");
  if (raw.v !== undefined && raw.v !== 1) notes.push("v: only version 1 is understood");
  const base = isRecord(raw.base) ? raw.base : {};
  const backdrop = isRecord(raw.backdrop) ? raw.backdrop : {};
  const glass = isRecord(backdrop.glass) ? backdrop.glass : {};
  const fonts = isRecord(raw.fonts) ? raw.fonts : {};

  let hue = num(base.hue, -Infinity, Infinity, DEFAULT_THEME.base.hue, "base.hue", notes);
  hue = ((hue % 360) + 360) % 360;

  let accent: ThemeV1["accent"] = "auto";
  if (raw.accent !== undefined && raw.accent !== "auto") {
    if (typeof raw.accent === "string" && hexToRgb(raw.accent)) accent = raw.accent.toLowerCase() as ThemeV1["accent"];
    else notes.push("accent: expected \"auto\" or a #rrggbb colour");
  }

  const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim().slice(0, 60) : DEFAULT_THEME.name;
  const font = (value: unknown, fallback: string) =>
    typeof value === "string" && value.trim() ? value.trim().slice(0, 120) : fallback;

  return {
    notes,
    theme: {
      v: 1,
      name,
      mode: pick(raw.mode, ["system", "dark", "light"] as const, DEFAULT_THEME.mode, "mode", notes),
      base: { hue, intensity: num(base.intensity, 0, 100, 0, "base.intensity", notes) },
      accent,
      contrast: num(raw.contrast, 0, 1, DEFAULT_THEME.contrast, "contrast", notes),
      backdrop: {
        kind: pick(backdrop.kind, ["desktop", "color", "image", "generated"] as const, "desktop", "backdrop.kind", notes),
        glass: { tint: num(glass.tint, 0, 1, DEFAULT_THEME.backdrop.glass.tint, "backdrop.glass.tint", notes) },
      },
      transparency: pick(raw.transparency, ["on", "off"] as const, DEFAULT_THEME.transparency, "transparency", notes),
      colorVision: pick(
        raw.colorVision,
        ["default", "protanopia", "deuteranopia", "tritanopia"] as const,
        "default",
        "colorVision",
        notes,
      ),
      fonts: {
        ui: font(fonts.ui, DEFAULT_THEME.fonts.ui),
        code: font(fonts.code, DEFAULT_THEME.fonts.code),
        codeSize: num(fonts.codeSize, 9, 24, DEFAULT_THEME.fonts.codeSize, "fonts.codeSize", notes),
      },
    },
  };
}

/** True when the colour inputs leave today's palette untouched. */
export function isDefaultPalette(theme: Pick<ThemeV1, "base" | "accent" | "contrast">): boolean {
  return theme.base.intensity === 0 && theme.accent === "auto" && theme.contrast === DEFAULT_THEME.contrast;
}
