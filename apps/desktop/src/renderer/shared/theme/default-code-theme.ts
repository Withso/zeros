// ──────────────────────────────────────────────────────────
// The Zeros "Default" code theme, one per app variant
// ──────────────────────────────────────────────────────────
//
// GitHub's colour roles (Shiki's github-dark-default / github-light-default)
// repainted with the palette below, plus the places the reference design
// differs from GitHub: type, attribute and shell-command names take the
// function colour, JSON keys and string escapes take the constant colour, and
// JSX expression braces stay plain text. Deriving from GitHub's theme keeps every language it covers
// coloured consistently without a hand-maintained scope list.
//
// Every code surface loads it by name like a bundled theme: the shared
// highlighter and its worker through shikiThemeInput, @pierre/diffs through the
// registration in diff-theme.ts. Syntax colours are code-theme data, not app
// tokens: the highlighter, its worker and xterm need concrete colours, so this
// file is on check:ui's raw-colour allowlist like the bundled themes it extends.
// ──────────────────────────────────────────────────────────

import type { DynamicImportThemeRegistration, ThemeRegistration } from "shiki";

export type CodeThemeVariant = "dark" | "light";

/** Persisted code-theme ids and Shiki theme names (the same strings). */
export const DEFAULT_CODE_THEME_NAMES = {
  dark: "zeros-default-dark",
  light: "zeros-default-light",
} as const;

interface Palette {
  fg: string;
  bg: string;
  comment: string;
  keyword: string;
  fn: string;
  variable: string;
  constant: string;
  string: string;
  tag: string;
}

export const DEFAULT_CODE_THEME_PALETTES: Record<CodeThemeVariant, Palette> = {
  dark: {
    fg: "#eae8e6",
    bg: "#141414",
    comment: "#8e8885",
    keyword: "#f87272",
    fn: "#e853ff",
    variable: "#fb923c",
    constant: "#61a6fa",
    string: "#ddc1b1",
    tag: "#49de80",
  },
  light: {
    fg: "#2c2826",
    bg: "#ffffff",
    comment: "#a5a09c",
    keyword: "#dc2828",
    fn: "#cb00eb",
    variable: "#e9560d",
    constant: "#2463eb",
    string: "#594545",
    tag: "#157f3c",
  },
};

const BASE_THEME: Record<CodeThemeVariant, string> = {
  dark: "github-dark-default",
  light: "github-light-default",
};

/** GitHub's base colours, by the palette role that replaces each. */
const GITHUB_ROLES: Record<CodeThemeVariant, Record<string, keyof Palette>> = {
  dark: {
    "#e6edf3": "fg",
    "#8b949e": "comment",
    "#ff7b72": "keyword",
    "#d2a8ff": "fn",
    "#ffa657": "variable",
    "#79c0ff": "constant",
    "#a5d6ff": "string",
    "#7ee787": "tag",
  },
  light: {
    "#1f2328": "fg",
    "#6e7781": "comment",
    "#cf222e": "keyword",
    "#8250df": "fn",
    "#953800": "variable",
    "#0550ae": "constant",
    "#0a3069": "string",
    "#116329": "tag",
  },
};

// Terminal slots that take a palette colour; the rest keep GitHub's.
const ANSI_ROLES: Record<string, keyof Palette> = {
  Red: "keyword",
  BrightRed: "keyword",
  Green: "tag",
  BrightGreen: "tag",
  Blue: "constant",
  BrightBlue: "constant",
  Magenta: "fn",
  BrightMagenta: "fn",
};

/** Which Default `name` is, or null for any other theme. */
export function defaultCodeThemeVariant(name: string): CodeThemeVariant | null {
  if (name === DEFAULT_CODE_THEME_NAMES.dark) return "dark";
  if (name === DEFAULT_CODE_THEME_NAMES.light) return "light";
  return null;
}

/** Repaint a GitHub theme registration as the Zeros Default for `variant`. */
export function buildDefaultCodeTheme(
  variant: CodeThemeVariant,
  github: ThemeRegistration,
): ThemeRegistration {
  const p = DEFAULT_CODE_THEME_PALETTES[variant];
  const roles = GITHUB_ROLES[variant];
  const recolor = (color: string | undefined) => {
    const role = color ? roles[color.toLowerCase()] : undefined;
    return role ? p[role] : color;
  };
  const colors: Record<string, string> = {
    ...github.colors,
    "editor.background": p.bg,
    "editor.foreground": p.fg,
  };
  for (const [slot, role] of Object.entries(ANSI_ROLES))
    colors[`terminal.ansi${slot}`] = p[role];
  const tokenColors = (github.tokenColors ?? github.settings ?? []).map((rule) =>
    rule.settings?.foreground
      ? { ...rule, settings: { ...rule.settings, foreground: recolor(rule.settings.foreground) } }
      : rule,
  );
  tokenColors.push(
    {
      scope: [
        "entity.name.type",
        "entity.other.inherited-class",
        "entity.other.attribute-name",
        "entity.name.command",
      ],
      settings: { foreground: p.fn },
    },
    // GitHub's own `string.regexp constant.character.escape` (tag colour) is
    // more specific, so regex escapes keep it.
    {
      scope: ["support.type.property-name.json", "constant.character.escape"],
      settings: { foreground: p.constant },
    },
    {
      scope: ["punctuation.section.embedded", "string punctuation.section.embedded"],
      settings: { foreground: p.fg },
    },
  );
  return {
    ...github,
    name: DEFAULT_CODE_THEME_NAMES[variant],
    displayName: "Default",
    type: variant,
    fg: p.fg,
    bg: p.bg,
    colors,
    settings: tokenColors,
    tokenColors,
  };
}

/** Shiki's `bundledThemes` map (passed in so this module never imports shiki
 *  at runtime; the highlighter, its worker and the diff renderer load it). */
export type BundledThemeLoaders = Record<string, DynamicImportThemeRegistration>;

const built = new Map<CodeThemeVariant, Promise<ThemeRegistration>>();

/** The Default for `variant`, built once per context. */
export function loadDefaultCodeTheme(
  variant: CodeThemeVariant,
  themes: BundledThemeLoaders,
): Promise<ThemeRegistration> {
  let pending = built.get(variant);
  if (!pending) {
    pending = themes[BASE_THEME[variant]]().then((m) => buildDefaultCodeTheme(variant, m.default));
    pending.catch(() => built.delete(variant));
    built.set(variant, pending);
  }
  return pending;
}

/** What to hand Shiki for a theme name: the name itself for a bundled theme,
 *  the built registration for a Zeros Default. */
export async function shikiThemeInput(
  name: string,
  themes: BundledThemeLoaders,
): Promise<string | ThemeRegistration> {
  const variant = defaultCodeThemeVariant(name);
  return variant ? loadDefaultCodeTheme(variant, themes) : name;
}
