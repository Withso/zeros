import { readFileSync } from "node:fs";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

const CACHED_DARK = "hsl(220 10% 8%)"; // check:ui ignore-line -- test data: a cached generated token value
const CACHED_LIGHT = "hsl(220 20% 96%)"; // check:ui ignore-line -- test data: a cached generated token value

const html = readFileSync("index.html", "utf8");
const prepaintScript = html.match(
  /<!-- Pre-bundle theme stamp[\s\S]*?<script>([\s\S]*?)<\/script>/,
)?.[1] ?? "";

if (!prepaintScript) throw new Error("Missing pre-bundle theme stamp");

function stamp(options: {
  storedMode?: string;
  durableMode?: string;
  systemPrefersDark?: boolean;
  savedTheme?: unknown;
  font?: unknown;
}) {
  const attributes = new Map<string, string>();
  const style = new Map<string, string>();
  const stored =
    options.storedMode === undefined
      ? null
      : JSON.stringify({ mode: options.storedMode });
  const window: Record<string, unknown> = {
    __ZEROS_APPEARANCE_MODE__: options.durableMode,
    matchMedia: () => ({ matches: options.systemPrefersDark ?? true }),
  };
  vm.runInNewContext(prepaintScript, {
    document: {
      documentElement: {
        setAttribute: (name: string, value: string) =>
          void attributes.set(name, value),
        style: { setProperty: (name: string, value: string) => void style.set(name, value) },
      },
    },
    localStorage: {
      getItem: (key: string) =>
        key === "zeros.appearance.codeFont" ? JSON.stringify(options.font) :
        key === "zeros.appearance.theme.v1"
          ? options.savedTheme === undefined ? null : JSON.stringify(options.savedTheme)
          : stored,
    },
    window,
  });
  return Object.assign(attributes, { style, painted: window.__ZEROS_PREPAINT_VARS__ });
}

describe("pre-bundle theme stamp", () => {
  it("stamps only data-theme — the retired palette attribute is gone", () => {
    const attributes = stamp({ storedMode: "dark" });
    expect(attributes.get("data-theme")).toBe("dark");
    expect(attributes.has("data-theme-palette")).toBe(false);
  });

  it("migrates a saved retired orka-black mode to dark", () => {
    const attributes = stamp({ storedMode: "orka-black" });
    expect(attributes.get("data-theme")).toBe("dark");
    expect(attributes.has("data-theme-palette")).toBe(false);
  });

  it("restores Light from the durable fallback after a cache purge", () => {
    const attributes = stamp({ durableMode: "light" });
    expect(attributes.get("data-theme")).toBe("light");
  });

  it("resolves System through the OS", () => {
    const attributes = stamp({
      storedMode: "system",
      systemPrefersDark: false,
    });
    expect(attributes.get("data-theme")).toBe("light");
    expect(attributes.has("data-theme-palette")).toBe(false);
  });

  it("paints the saved theme's cached values for the variant it stamps", () => {
    const savedTheme = {
      theme: { base: { hue: 220, intensity: 60 } },
      vars: {
        dark: { "--nav-bg": CACHED_DARK, "--bg1": "url(x)" },
        light: { "--nav-bg": CACHED_LIGHT },
      },
    };
    const light = stamp({ storedMode: "light", savedTheme });
    expect(Object.fromEntries(light.style)).toEqual({ "--nav-bg": CACHED_LIGHT });
    expect(light.painted).toEqual(["--nav-bg"]);
    const dark = stamp({ storedMode: "dark", savedTheme });
    expect(Object.fromEntries(dark.style)).toEqual({ "--nav-bg": CACHED_DARK });
    expect(stamp({ storedMode: "dark" }).style.size).toBe(0);
  });
});

it("quotes one family before first paint, skipping damaged cache values", () => {
  const family = 'A", "B\\字';
  const property = "--code-family";
  expect(stamp({ font: { v: 1, family } }).style.get(property)).toBe(JSON.stringify(family));
  for (const value of ["", "x".repeat(129), "Geist Mono", ".hidden", "a;}", "a\nb", 3, null]) {
    expect(stamp({ font: { v: 1, family: value } }).style.has(property)).toBe(false);
  }
});
