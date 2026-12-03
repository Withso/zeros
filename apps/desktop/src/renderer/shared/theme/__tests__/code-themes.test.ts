import { describe, it, expect } from "vitest";
import {
  CODE_THEMES,
  DEFAULT_CODE_THEME_ID,
  codeThemesForVariant,
  defaultCodeThemeForVariant,
  migrateLegacyCodeTheme,
  resolveCodeTheme,
  resolveCodeThemeForVariant,
} from "../code-themes";
import { resolveDiffTheme } from "../diff-theme";
import { DEFAULT_CODE_THEME_NAMES } from "../default-code-theme";

describe("resolveCodeTheme", () => {
  it("resolves a known id to its shiki theme name", () => {
    expect(resolveCodeTheme("dracula").shiki).toBe("dracula");
    expect(resolveCodeTheme("default").shiki).toBe("github-dark-default");
  });

  it("falls back to the dark Default for an unknown/undefined id", () => {
    expect(resolveCodeTheme("does-not-exist").id).toBe(DEFAULT_CODE_THEME_ID);
    expect(resolveCodeTheme(undefined).id).toBe(DEFAULT_CODE_THEME_ID);
  });

  it("the dark Default is the Zeros theme, labelled Default", () => {
    expect(DEFAULT_CODE_THEME_ID).toBe("zeros-default-dark");
    const def = resolveCodeTheme(DEFAULT_CODE_THEME_ID);
    expect(def.shiki).toBe(DEFAULT_CODE_THEME_NAMES.dark);
    expect(def.label).toBe("Default");
    expect(def.appearance).toBe("dark");
  });

  it("keeps the persisted id 'default' meaning GitHub Dark, relabelled", () => {
    const gh = resolveCodeTheme("default");
    expect(gh.id).toBe("default");
    expect(gh.shiki).toBe("github-dark-default");
    expect(gh.label).toBe("GitHub Dark");
  });
});

describe("resolveDiffTheme", () => {
  it("drives BOTH dark/light keys with the picked theme + tracks appearance", () => {
    const r = resolveDiffTheme("dracula");
    expect(r.theme.dark).toBe("dracula");
    expect(r.theme.light).toBe("dracula");
    expect(r.themeType).toBe("dark");
  });

  it("a light pick flips themeType so @pierre's light-dark() chrome follows", () => {
    const r = resolveDiffTheme("catppuccin-latte");
    expect(r.theme.light).toBe("catppuccin-latte");
    expect(r.themeType).toBe("light");
  });

  it("defaults to the Zeros Default when no id is given", () => {
    expect(resolveDiffTheme().theme.dark).toBe(DEFAULT_CODE_THEME_NAMES.dark);
  });

  it("registers both Zeros Defaults with the diff renderer", async () => {
    await import("../diff-theme");
    const { resolveTheme } = await import("@pierre/diffs");
    for (const variant of ["dark", "light"] as const) {
      const theme = await resolveTheme(DEFAULT_CODE_THEME_NAMES[variant]);
      expect(theme.name).toBe(DEFAULT_CODE_THEME_NAMES[variant]);
      expect(theme.type).toBe(variant);
    }
  }, 30_000);
});

describe("catalog", () => {
  it("offers the agreed dark set in order (Default first)", () => {
    expect(codeThemesForVariant("dark").map((t) => t.id)).toEqual([
      "zeros-default-dark",
      "catppuccin-mocha",
      "default",
      "dracula",
      "nord",
      "tokyo-night",
      "gruvbox-dark",
      "solarized-dark",
      "one-dark-pro",
      "dark-plus",
      "monokai",
      "night-owl",
      "rose-pine-moon",
      "kanagawa-wave",
      "everforest-dark",
    ]);
  });

  it("offers the agreed light set in order (Default first)", () => {
    expect(codeThemesForVariant("light").map((t) => t.id)).toEqual([
      "zeros-default-light",
      "catppuccin-latte",
      "github-light",
      "one-light",
      "solarized-light",
      "gruvbox-light",
      "rose-pine-dawn",
      "light-plus",
      "github-light-high-contrast",
      "night-owl-light",
      "kanagawa-lotus",
    ]);
  });

  it("labels exactly one theme Default per variant", () => {
    for (const v of ["dark", "light"] as const) {
      expect(codeThemesForVariant(v).filter((t) => t.label === "Default")).toHaveLength(1);
    }
  });

  it("splits the whole catalog by appearance — nothing unlisted", () => {
    expect(
      codeThemesForVariant("dark").length + codeThemesForVariant("light").length,
    ).toBe(CODE_THEMES.length);
    for (const t of codeThemesForVariant("dark")) expect(t.appearance).toBe("dark");
    for (const t of codeThemesForVariant("light")) expect(t.appearance).toBe("light");
  });

  it("offers one dark Catppuccin flavor (the rest are redundant under the uniform bg)", () => {
    expect(CODE_THEMES.find((t) => t.id === "catppuccin-mocha")).toBeDefined();
    for (const id of ["catppuccin-macchiato", "catppuccin-frappe"]) {
      expect(CODE_THEMES.find((t) => t.id === id)).toBeUndefined();
    }
  });

  it("every entry is a bundled shiki theme or a Zeros Default, of its own polarity", async () => {
    const { bundledThemes } = await import("shiki");
    const zeros = Object.values(DEFAULT_CODE_THEME_NAMES) as string[];
    for (const t of CODE_THEMES) {
      expect(
        t.shiki in bundledThemes || zeros.includes(t.shiki),
        `unknown shiki theme: ${t.shiki}`,
      ).toBe(true);
      if (zeros.includes(t.shiki)) continue;
      const theme = (await bundledThemes[t.shiki as keyof typeof bundledThemes]()).default;
      expect(theme.type, t.shiki).toBe(t.appearance);
    }
  });

  it("picks the Zeros Default for the app variant", () => {
    expect(defaultCodeThemeForVariant("dark")).toBe("zeros-default-dark");
    expect(defaultCodeThemeForVariant("orka-night")).toBe("zeros-default-dark");
    expect(defaultCodeThemeForVariant("neutral")).toBe("zeros-default-dark");
    expect(defaultCodeThemeForVariant("light")).toBe("zeros-default-light");
  });
});

describe("resolveCodeThemeForVariant", () => {
  it("an explicit pick wins within its own variant", () => {
    expect(resolveCodeThemeForVariant("dracula", "dark").id).toBe("dracula");
    expect(resolveCodeThemeForVariant("default", "dark").id).toBe("default");
    expect(resolveCodeThemeForVariant("one-light", "light").id).toBe("one-light");
  });

  it("no pick → the variant default", () => {
    expect(resolveCodeThemeForVariant(undefined, "dark").id).toBe("zeros-default-dark");
    expect(resolveCodeThemeForVariant(undefined, "light").id).toBe(
      "zeros-default-light",
    );
  });

  it("a wrong-polarity or unknown pick falls back to the variant default", () => {
    // Never render dark token colors on the light app bg (or vice versa).
    expect(resolveCodeThemeForVariant("dracula", "light").id).toBe(
      "zeros-default-light",
    );
    expect(resolveCodeThemeForVariant("catppuccin-latte", "dark").id).toBe(
      "zeros-default-dark",
    );
    expect(resolveCodeThemeForVariant("does-not-exist", "light").id).toBe(
      "zeros-default-light",
    );
  });

  it("resolution always matches the variant's polarity (invariant)", () => {
    for (const t of CODE_THEMES) {
      expect(resolveCodeThemeForVariant(t.id, "dark").appearance).toBe("dark");
      expect(resolveCodeThemeForVariant(t.id, "light").appearance).toBe("light");
    }
  });
});

describe("migrateLegacyCodeTheme", () => {
  it("'default' — the value the old store froze for non-pickers — becomes 'no pick'", () => {
    expect(migrateLegacyCodeTheme("default")).toEqual({});
  });

  it("an unknown/retired id becomes 'no pick'", () => {
    expect(migrateLegacyCodeTheme("catppuccin-macchiato")).toEqual({});
  });

  it("a real pick lands in the slot of its own appearance", () => {
    expect(migrateLegacyCodeTheme("dracula")).toEqual({ dark: "dracula" });
    expect(migrateLegacyCodeTheme("catppuccin-latte")).toEqual({
      light: "catppuccin-latte",
    });
  });
});
