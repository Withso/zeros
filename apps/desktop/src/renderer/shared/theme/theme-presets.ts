// The looks Settings → Appearance offers. Theme data like the code themes:
// hues and accent colours, not UI styling, so the hex values live here.

import type { ThemeColorInput } from "./theme-generator";

export interface ThemePreset {
  id: string;
  name: string;
  hue: number;
  intensity: number;
}

/** Built-in looks; each sets Hue and Intensity and puts Accent on Auto. */
export const THEME_PRESETS: readonly ThemePreset[] = [
  { id: "zeros", name: "Zeros", hue: 250, intensity: 0 },
  { id: "slate", name: "Slate", hue: 255, intensity: 50 },
  { id: "ocean", name: "Ocean", hue: 220, intensity: 60 },
  { id: "moss", name: "Moss", hue: 150, intensity: 45 },
  { id: "dune", name: "Dune", hue: 60, intensity: 45 },
  { id: "rose", name: "Rose", hue: 350, intensity: 40 },
  { id: "iris", name: "Iris", hue: 290, intensity: 55 },
];

/** Accent choices besides Auto. No red, yellow or green: those read as
 *  status colours (decided with Arun, 2026-12-05). */
export const ACCENT_SWATCHES: readonly { label: string; hex: `#${string}` }[] = [
  { label: "Blue", hex: "#4489ff" },
  { label: "Violet", hex: "#8e4ec6" },
  { label: "Pink", hex: "#d6409f" },
  { label: "Orange", hex: "#f76b15" },
  { label: "Teal", hex: "#12a594" },
  { label: "Cyan", hex: "#05a2c2" },
  { label: "Grey", hex: "#8b8d98" },
];

export function presetInput(preset: ThemePreset): ThemeColorInput {
  return { base: { hue: preset.hue, intensity: preset.intensity }, accent: "auto", contrast: 0.5 };
}

/** The preset a theme's colours match, or null for a custom look. Contrast is
 *  its own setting, kept when a preset is picked. Intensity 0 is the shipped
 *  neutral palette whatever the hue, so it is always Zeros. */
export function matchPreset(input: ThemeColorInput): ThemePreset | null {
  if (input.accent !== "auto") return null;
  if (input.base.intensity === 0) return THEME_PRESETS[0];
  return (
    THEME_PRESETS.find((p) => p.intensity === input.base.intensity && p.hue === input.base.hue) ?? null
  );
}

/** Contrast in words: the two ends and the default have names. */
export function contrastLabel(contrast: number): string {
  if (contrast === 0.5) return "Default";
  if (contrast === 0) return "Soft";
  if (contrast === 1) return "High";
  return String(Math.round(contrast * 100));
}
