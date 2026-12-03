import { describe, it, expect, beforeAll } from "vitest";
import { createHighlighter, bundledThemes, type BundledTheme, type Highlighter } from "shiki";

import {
  DEFAULT_CODE_THEME_NAMES,
  DEFAULT_CODE_THEME_PALETTES,
  loadDefaultCodeTheme,
  shikiThemeInput,
} from "../default-code-theme";

// The roles below were measured from the reference screenshots the Default was
// matched to: GitHub's scope map with its own palette, plus the places it
// differs from GitHub (type, attribute and command names, JSON keys, escapes,
// JSX braces).
const SAMPLES = {
  ts: [
    "export const LIMIT = 3;",
    "interface Job extends Base<unknown> {}",
    "function run(job: Job): Promise<void> {",
    "  // note",
    '  const nl = "\\n", re = /a\\/b/;',
    "  return job.go(`id ${LIMIT}`);",
    "}",
  ].join("\n"),
  tsx: '<div className="card">{body}</div>',
  css: "a:hover { color: var(--accent); width: 1px; }",
  shellscript: 'for i in $(seq 1 3); do echo "$i"; done',
  json: '{ "name": true }',
};

let hl: Highlighter;
beforeAll(async () => {
  hl = await createHighlighter({
    themes: [
      await loadDefaultCodeTheme("dark", bundledThemes),
      await loadDefaultCodeTheme("light", bundledThemes),
    ],
    langs: Object.keys(SAMPLES),
  });
}, 30_000);

/** Colour of the first token that is `text`, or failing that contains it
 *  (shiki merges neighbouring tokens of one colour). */
function colorOf(lang: keyof typeof SAMPLES, theme: string, text: string): string {
  const tokens = hl.codeToTokensBase(SAMPLES[lang], { lang, theme: theme as BundledTheme }).flat();
  const token =
    tokens.find((t) => t.content.trim() === text) ?? tokens.find((t) => t.content.includes(text));
  if (token) return (token.color ?? "").toLowerCase();
  throw new Error(`no "${text}" token in the ${lang} sample`);
}

describe.each(["dark", "light"] as const)("the %s Default", (variant) => {
  const name = DEFAULT_CODE_THEME_NAMES[variant];
  const p = DEFAULT_CODE_THEME_PALETTES[variant];
  const roles: Array<[keyof typeof SAMPLES, string, keyof typeof p]> = [
    ["ts", "export", "keyword"],
    ["ts", "LIMIT", "constant"],
    ["ts", "3", "constant"],
    ["ts", "Job", "fn"],
    ["ts", "Base", "fn"],
    ["ts", "unknown", "constant"],
    ["ts", "run", "fn"],
    ["ts", "job", "variable"],
    ["ts", "Promise", "fn"],
    ["ts", "go", "fn"],
    ["ts", "${", "string"],
    ["ts", "\\n", "constant"],
    ["ts", "\\/", "tag"],
    ["ts", "// note", "comment"],
    ["ts", "`id ", "string"],
    ["tsx", "div", "tag"],
    ["tsx", "className", "fn"],
    ["tsx", "{", "fg"],
    ["css", ":hover", "fn"],
    ["css", "color", "constant"],
    ["css", "--accent", "variable"],
    ["css", "px", "keyword"],
    ["shellscript", "seq", "fn"],
    ["shellscript", "echo", "constant"],
    ["json", '"name"', "constant"],
  ];

  it.each(roles)("%s %j takes the %s color", (lang, text, role) => {
    expect(colorOf(lang, name, text)).toBe(p[role].toLowerCase());
  });

  it("is named, typed and painted for its variant, with a full terminal palette", async () => {
    const theme = hl.getTheme(name);
    expect(theme.name).toBe(name);
    expect(theme.type).toBe(variant);
    expect(theme.fg.toLowerCase()).toBe(p.fg.toLowerCase());
    for (const slot of ["Red", "Green", "Yellow", "Blue", "Magenta", "Cyan", "White", "Black"]) {
      expect(theme.colors?.[`terminal.ansi${slot}`]).toMatch(/^#/);
      expect(theme.colors?.[`terminal.ansiBright${slot}`]).toMatch(/^#/);
    }
    expect(theme.colors?.["terminal.ansiRed"]).toBe(p.keyword);
    expect(theme.colors?.["terminal.ansiBlue"]).toBe(p.constant);
  });
});

describe("shikiThemeInput", () => {
  it("passes a bundled theme name through for shiki to load itself", async () => {
    expect(await shikiThemeInput("dracula", bundledThemes)).toBe("dracula");
  });

  it("builds a Zeros Default once and returns the same registration", async () => {
    const a = await shikiThemeInput(DEFAULT_CODE_THEME_NAMES.dark, bundledThemes);
    const b = await shikiThemeInput(DEFAULT_CODE_THEME_NAMES.dark, bundledThemes);
    expect(typeof a).toBe("object");
    expect(a).toBe(b);
  });
});
