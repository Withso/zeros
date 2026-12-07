// Today's colour tokens as data for the theme generator, read from the same
// DTCG JSON that build-tokens.mjs compiles into styles/zeros-tokens.css, so
// the generator's anchors can never drift from the CSS the app ships.

import baseTokens from "../../../../../../styles/tokens/base.tokens.json";
import lightTokens from "../../../../../../styles/tokens/light.tokens.json";
import { hslToRgb, type Rgb } from "./color-math";
import type { ThemeAppearance } from "./theme-schema";

export type ThemeRole =
  | "chrome" | "pane" | "elevated" | "text" | "border" | "inverse"
  | "accent" | "status" | "content" | "fixed";

export type PaletteEntry =
  | { role: ThemeRole; alias: string }
  | { role: ThemeRole; rgb: Rgb; alpha?: number };

/** Token name (CSS custom property without the leading dashes) → entry. */
export type Palette = ReadonlyMap<string, PaletteEntry>;

interface TokenJson {
  $type?: string;
  $value?: unknown;
  $extensions?: { "org.zeros"?: { cssName?: string; role?: ThemeRole } };
}

const ALIAS = /^\{tokens\.([a-z0-9-]+)\}$/;

function cssNames(tokens: Record<string, TokenJson>): Map<string, string> {
  const names = new Map<string, string>();
  for (const [key, token] of Object.entries(tokens)) {
    const cssName = token.$extensions?.["org.zeros"]?.cssName;
    if (cssName) names.set(key, cssName.slice(2));
  }
  return names;
}

function entries(tokens: Record<string, TokenJson>, names: Map<string, string>): Map<string, PaletteEntry> {
  const out = new Map<string, PaletteEntry>();
  for (const [key, token] of Object.entries(tokens)) {
    if (token.$type !== "color") continue;
    const meta = token.$extensions?.["org.zeros"];
    const name = names.get(key);
    if (!meta?.role || !name) throw new Error(`Colour token ${key} has no theme role; build-tokens.mjs requires one`);
    const value = token.$value;
    if (typeof value === "string") {
      const alias = ALIAS.exec(value);
      const target = alias && names.get(alias[1]);
      if (!target) throw new Error(`Colour token ${key} aliases an unknown token: ${value}`);
      out.set(name, { role: meta.role, alias: target });
      continue;
    }
    const color = value as { colorSpace?: string; components?: number[]; alpha?: number };
    if (!Array.isArray(color.components) || color.components.length !== 3) continue;
    const [a, b, c] = color.components;
    const rgb: Rgb = color.colorSpace === "hsl" ? hslToRgb(a, b, c) : [a, b, c];
    out.set(name, color.alpha === undefined ? { role: meta.role, rgb } : { role: meta.role, rgb, alpha: color.alpha });
  }
  return out;
}

let cache: Record<ThemeAppearance, Palette> | null = null;

/** The shipped Dark and Light palettes. Light inherits every token it does
 *  not redeclare, exactly as the CSS cascade does. */
export function appPalettes(): Record<ThemeAppearance, Palette> {
  if (cache) return cache;
  const base = (baseTokens as { tokens: Record<string, TokenJson> }).tokens;
  const light = (lightTokens as { tokens: Record<string, TokenJson> }).tokens;
  const names = cssNames(base);
  const dark = entries(base, names);
  cache = { dark, light: new Map([...dark, ...entries(light, names)]) };
  return cache;
}
