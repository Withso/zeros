// ──────────────────────────────────────────────────────────
// Appearance store — per-variant code-theme resolution
// ──────────────────────────────────────────────────────────
//
// Guards the 2026-07-12 fix for THE light-theme bug: the old store computed
// the variant default once at module load and then persisted it as an
// explicit pick, so light-theme users kept dark syntax colors forever
// (near-white code on the white editor/terminal/diff surfaces).
//
// The store is module-level stateful and reads localStorage / matchMedia /
// document at import time, so every test stubs the globals and dynamically
// imports a FRESH module instance (vi.resetModules).

import { describe, it, expect, beforeEach, vi } from "vitest";

const CACHED_DARK = "hsl(220 10% 8%)"; // check:ui ignore-line -- test data: a cached generated token value

const KEY = "zeros.appearance.v2";

function installDom(opts: { prefersDark?: boolean; stored?: unknown } = {}) {
  const systemListeners: Array<() => void> = [];
  const pageListeners: Array<{ type: string; fn: () => void }> = [];
  const storage = new Map<string, string>();
  const attributes = new Map<string, string>();
  const style = new Map<string, string>();
  if (opts.stored !== undefined) storage.set(KEY, JSON.stringify(opts.stored));
  const mql = {
    matches: opts.prefersDark ?? true,
    addEventListener: (_: string, fn: () => void) => {
      systemListeners.push(fn);
    },
  };
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => void storage.set(k, v),
    removeItem: (k: string) => void storage.delete(k),
  });
  vi.stubGlobal("window", {
    matchMedia: () => mql,
    addEventListener: (type: string, fn: () => void) => {
      pageListeners.push({ type, fn });
    },
    requestAnimationFrame: (fn: () => void) => {
      fn();
      return 0;
    },
  });
  vi.stubGlobal("document", {
    documentElement: {
      setAttribute: (name: string, value: string) =>
        void attributes.set(name, value),
      removeAttribute: (name: string) => void attributes.delete(name),
      classList: { add: () => {}, remove: () => {} },
      style: {
        getPropertyValue: (name: string) => style.get(name) ?? "",
        setProperty: (name: string, value: string) => void style.set(name, value),
        removeProperty: (name: string) => void style.delete(name),
      },
    },
    addEventListener: (type: string, fn: () => void) => {
      pageListeners.push({ type, fn });
    },
  });
  return {
    attributes,
    style,
    storage,
    /** Simulate a macOS appearance flip (prefers-color-scheme change). */
    flipSystem(dark: boolean) {
      mql.matches = dark;
      for (const fn of systemListeners) fn();
    },
    /** macOS flips appearance while the window is hidden: Chromium updates
     *  the media query but delivers no change event. */
    flipSystemWhileHidden(dark: boolean) {
      mql.matches = dark;
    },
    /** Another window wrote `key`. */
    fireStorage(key: string) {
      for (const listener of pageListeners) {
        if (listener.type === "storage") {
          (listener.fn as (e: { key: string; newValue: string | null }) => void)({ key, newValue: storage.get(key) ?? null });
        }
      }
    },
    /** The window shows or takes focus again. */
    fire(type: "visibilitychange" | "focus" | "blur") {
      for (const listener of pageListeners) {
        if (listener.type === type) listener.fn();
      }
    },
  };
}

async function freshStore() {
  vi.resetModules();
  return import("../store");
}

beforeEach(() => {
  vi.unstubAllGlobals();
});

describe("codeTheme resolution follows the variant", () => {
  it("no stored pick: each app variant gets its Zeros Default", async () => {
    installDom({ stored: { mode: "dark" } });
    let store = await freshStore();
    expect(store.getPrefs().codeTheme).toBe("zeros-default-dark");

    installDom({ stored: { mode: "light" } });
    store = await freshStore();
    expect(store.getPrefs().codeTheme).toBe("zeros-default-light");
    expect(store.getVariant()).toBe("light");
  });

  it("never stamps the retired palette attribute", async () => {
    const dom = installDom({ stored: { mode: "dark" } });
    const store = await freshStore();
    expect(store.getThemeId()).toBe("dark");
    expect(dom.attributes.get("data-theme")).toBe("dark");
    expect(dom.attributes.has("data-theme-palette")).toBe(false);

    store.setPrefs({ mode: "light" });
    expect(store.getThemeId()).toBe("light");
    expect(dom.attributes.get("data-theme")).toBe("light");
    expect(dom.attributes.has("data-theme-palette")).toBe(false);
  });

  it("re-resolves live on a mode change — the old bug froze it at load", async () => {
    installDom({ stored: { mode: "dark" } });
    const store = await freshStore();
    expect(store.getPrefs().codeTheme).toBe("zeros-default-dark");
    store.setPrefs({ mode: "light" });
    expect(store.getPrefs().codeTheme).toBe("zeros-default-light");
    store.setPrefs({ mode: "dark" });
    expect(store.getPrefs().codeTheme).toBe("zeros-default-dark");
  });

  it("re-resolves (and notifies) on an OS flip in system mode", async () => {
    const dom = installDom({ prefersDark: true, stored: { mode: "system" } });
    const store = await freshStore();
    const seen: string[] = [];
    store.subscribe(() => seen.push(store.getPrefs().codeTheme));
    expect(store.getVariant()).toBe("dark");

    dom.flipSystem(false);
    expect(store.getVariant()).toBe("light");
    expect(store.getPrefs().codeTheme).toBe("zeros-default-light");
    // Subscribers must fire — the pre-fix store emitted a reference-equal
    // prefs object here and every useSyncExternalStore consumer bailed.
    expect(seen).toEqual(["zeros-default-light"]);
  });

  it.each(["visibilitychange", "focus"] as const)(
    "catches an OS flip missed while hidden on %s",
    async (type) => {
      const dom = installDom({ prefersDark: true, stored: { mode: "system" } });
      const store = await freshStore();
      const seen: string[] = [];
      store.subscribe(() => seen.push(store.getVariant()));

      dom.flipSystemWhileHidden(false);
      expect(store.getVariant()).toBe("dark");
      dom.fire(type);
      expect(store.getVariant()).toBe("light");
      expect(dom.attributes.get("data-theme")).toBe("light");
      expect(store.getPrefs().codeTheme).toBe("zeros-default-light");
      // Unchanged appearance on the next show or focus repaints nothing.
      dom.fire(type);
      expect(seen).toEqual(["light"]);
    },
  );

  it("leaves an explicit mode alone when the window shows again", async () => {
    const dom = installDom({ prefersDark: true, stored: { mode: "dark" } });
    const store = await freshStore();
    const seen: string[] = [];
    store.subscribe(() => seen.push(store.getVariant()));
    dom.flipSystemWhileHidden(false);
    dom.fire("visibilitychange");
    dom.fire("focus");
    expect(store.getVariant()).toBe("dark");
    expect(seen).toEqual([]);
  });
});

describe("explicit picks", () => {
  it("are remembered per variant and don't leak across", async () => {
    installDom({ stored: { mode: "dark" } });
    const store = await freshStore();
    store.setPrefs({ codeTheme: "dracula" });
    expect(store.getPrefs().codeTheme).toBe("dracula");

    store.setPrefs({ mode: "light" });
    expect(store.getPrefs().codeTheme).toBe("zeros-default-light"); // not dracula
    store.setPrefs({ codeTheme: "one-light" });
    expect(store.getPrefs().codeTheme).toBe("one-light");

    store.setPrefs({ mode: "dark" });
    expect(store.getPrefs().codeTheme).toBe("dracula"); // dark pick survived
  });

  it("persists ONLY explicit picks — never the derived default", async () => {
    const dom = installDom({ stored: { mode: "dark" } });
    const store = await freshStore();
    // A mode-only change must not freeze the resolved default into storage
    // (the exact mechanism of the original bug).
    store.setPrefs({ mode: "light" });
    const onDisk = JSON.parse(dom.storage.get(KEY)!);
    expect(onDisk.codeThemes).toEqual({});

    store.setPrefs({ codeTheme: "github-light" });
    const after = JSON.parse(dom.storage.get(KEY)!);
    expect(after.codeThemes).toEqual({ light: "github-light" });
  });
});

// 2026-11-09: Settings → Appearance → Chat width. The pick rides the same
// stored prefs as the theme and stamps <html> before first paint, so the
// chat never opens at one width and jumps to another.
describe("chat width", () => {
  it("defaults to normal and stamps the document before first paint", async () => {
    const dom = installDom({ stored: { mode: "dark" } });
    const store = await freshStore();
    expect(store.getPrefs().chatWidth).toBe("normal");
    expect(dom.attributes.get("data-chat-width")).toBe("normal");
  });

  it("applies and persists a pick, keeps it across a theme change and reads it back", async () => {
    const dom = installDom({ stored: { mode: "dark" } });
    let store = await freshStore();
    store.setPrefs({ chatWidth: "wide" });
    expect(store.getPrefs().chatWidth).toBe("wide");
    expect(dom.attributes.get("data-chat-width")).toBe("wide");
    store.setPrefs({ mode: "light" });
    expect(store.getPrefs().chatWidth).toBe("wide");
    const onDisk = JSON.parse(dom.storage.get(KEY)!);
    expect(onDisk).toMatchObject({ mode: "light", chatWidth: "wide" });

    const relaunched = installDom({ stored: onDisk });
    store = await freshStore();
    expect(store.getPrefs().chatWidth).toBe("wide");
    expect(relaunched.attributes.get("data-chat-width")).toBe("wide");
  });

  it("reads a missing or unknown width as normal", async () => {
    for (const chatWidth of [undefined, "huge", 3]) {
      installDom({ stored: { mode: "dark", chatWidth } });
      const store = await freshStore();
      expect(store.getPrefs().chatWidth).toBe("normal");
    }
  });
});

describe("durable-mode fallback (localStorage purged)", () => {
  it("adopts the preload-exposed userData mode when localStorage is empty", async () => {
    installDom(); // no stored prefs — simulates an OS purge of Caches
    (globalThis.window as unknown as Record<string, unknown>)[
      "__ZEROS_APPEARANCE_MODE__"
    ] = "light";
    const store = await freshStore();
    expect(store.getPrefs().mode).toBe("light");
    expect(store.getVariant()).toBe("light");
    expect(store.getPrefs().codeTheme).toBe("zeros-default-light");
  });

  it("an actual localStorage value still wins over the fallback", async () => {
    installDom({ stored: { mode: "dark" } });
    (globalThis.window as unknown as Record<string, unknown>)[
      "__ZEROS_APPEARANCE_MODE__"
    ] = "light";
    const store = await freshStore();
    expect(store.getPrefs().mode).toBe("dark");
  });

  it("ignores a durable retired orka-black mode and falls back to the default", async () => {
    const dom = installDom();
    (globalThis.window as unknown as Record<string, unknown>)[
      "__ZEROS_APPEARANCE_MODE__"
    ] = "orka-black";
    const store = await freshStore();
    expect(store.getPrefs().mode).toBe("dark");
    expect(store.getVariant()).toBe("dark");
    expect(dom.attributes.has("data-theme-palette")).toBe(false);
  });
});

describe("legacy storage migration", () => {
  it("unfreezes the old implicit 'default' — light users get the light Default", async () => {
    installDom({ stored: { mode: "light", codeTheme: "default" } });
    const store = await freshStore();
    expect(store.getPrefs().codeTheme).toBe("zeros-default-light");
  });

  it("keeps a real legacy pick, slotted by its appearance", async () => {
    installDom({ stored: { mode: "dark", codeTheme: "nord" } });
    const store = await freshStore();
    expect(store.getPrefs().codeTheme).toBe("nord");
    store.setPrefs({ mode: "light" });
    expect(store.getPrefs().codeTheme).toBe("zeros-default-light");
    store.setPrefs({ mode: "dark" });
    expect(store.getPrefs().codeTheme).toBe("nord");
  });

  it("migrates retired modes the same as before (high-contrast → system)", async () => {
    installDom({ prefersDark: true, stored: { mode: "high-contrast" } });
    const store = await freshStore();
    expect(store.getPrefs().mode).toBe("system");
    expect(store.getVariant()).toBe("dark");
  });

  it("migrates every retired orka id to dark", async () => {
    for (const legacy of ["orka-night", "orka-black"]) {
      installDom({ stored: { mode: legacy } });
      const store = await freshStore();
      expect(store.getPrefs().mode, legacy).toBe("dark");
      expect(store.getThemeId(), legacy).toBe("dark");
    }
  });
});

describe("generated colour themes", () => {
  it("paints overrides on <html>, regenerates on a mode flip and clears on reset", async () => {
    const dom = installDom({ stored: { mode: "dark" } });
    const store = await freshStore();
    const start = store.getAppThemeRevision();
    expect(dom.style.size).toBe(0);

    const { problems } = await store.setColorTheme({ base: { hue: 250, intensity: 80 }, accent: "auto", contrast: 0.5 });
    expect(problems).toEqual([]);
    const dark = dom.style.get("--nav-bg");
    expect(dark).toMatch(/^hsl\(/);
    expect(store.getAppThemeRevision()).toBeGreaterThan(start);

    store.setPrefs({ mode: "light" });
    expect(dom.style.get("--nav-bg")).toMatch(/^hsl\(/);
    expect(dom.style.get("--nav-bg")).not.toBe(dark);
    // Exactly Light's overrides remain: none of Dark's linger to beat the Light block.
    const { generateTheme } = await import("../theme-generator");
    const lightVars = generateTheme({ base: { hue: 250, intensity: 80 }, accent: "auto", contrast: 0.5 }, "light").vars;
    expect(Object.fromEntries(dom.style)).toEqual(lightVars);

    const before = store.getAppThemeRevision();
    await store.setColorTheme(null);
    expect(dom.style.size).toBe(0);
    expect(store.getAppThemeRevision()).toBeGreaterThan(before);
  });

  it("does not bump the revision when nothing painted changed", async () => {
    installDom({ stored: { mode: "dark" } });
    const store = await freshStore();
    const start = store.getAppThemeRevision();
    store.setPrefs({ chatWidth: "wide" });
    expect(store.getAppThemeRevision()).toBe(start);
    await store.setColorTheme({ base: { hue: 40, intensity: 0 }, accent: "auto", contrast: 0.5 });
    expect(store.getAppThemeRevision()).toBe(start);
  });
});

describe("generated colour theme requests", () => {
  it("lets the latest call win while the generator loads", async () => {
    const dom = installDom({ stored: { mode: "dark" } });
    const store = await freshStore();
    const pending = store.setColorTheme({ base: { hue: 30, intensity: 90 }, accent: "auto", contrast: 0.5 });
    await store.setColorTheme(null);
    await pending;
    expect(dom.style.size).toBe(0);
  });

  it("follows an OS appearance flip in System mode", async () => {
    const dom = installDom({ stored: { mode: "system" }, prefersDark: true });
    const store = await freshStore();
    await store.setColorTheme({ base: { hue: 140, intensity: 60 }, accent: "auto", contrast: 0.5 });
    const dark = Object.fromEntries(dom.style);
    dom.flipSystem(false);
    const { generateTheme } = await import("../theme-generator");
    expect(Object.fromEntries(dom.style)).toEqual(
      generateTheme({ base: { hue: 140, intensity: 60 }, accent: "auto", contrast: 0.5 }, "light").vars,
    );
    expect(Object.fromEntries(dom.style)).not.toEqual(dark);
  });

  it("fills an empty or partial theme with defaults instead of throwing", async () => {
    const dom = installDom({ stored: { mode: "dark" } });
    const store = await freshStore();
    await expect(store.setColorTheme({})).resolves.toBeDefined();
    expect(dom.style.size).toBe(0);
    await expect(store.setColorTheme({ base: { hue: 140, intensity: 60 } })).resolves.toBeDefined();
    const { generateTheme } = await import("../theme-generator");
    expect(Object.fromEntries(dom.style)).toEqual(
      generateTheme({ base: { hue: 140, intensity: 60 }, accent: "auto", contrast: 0.5 }, "dark").vars,
    );
    expect(() => store.setPrefs({ mode: "light" })).not.toThrow();
  });

  it("tells the caller what it replaced, clamped or moved", async () => {
    installDom({ stored: { mode: "dark" } });
    const store = await freshStore();
    expect((await store.setColorTheme("nope")).notes).toEqual(["theme: expected an object"]);
    const clamped = await store.setColorTheme({ base: { hue: 10, intensity: 400 }, accent: "auto", contrast: 0.5 });
    expect(clamped.notes).toEqual(["base.intensity: clamped to 0–100"]);
    // check:ui ignore-next -- test input: a chosen accent equal to status red, not UI colour.
    const moved = await store.setColorTheme({ base: { hue: 250, intensity: 0 }, accent: "#e5484d", contrast: 0.5 });
    expect(moved.adjusted).toContain("accent");
  });
});

describe("saved colour theme", () => {
  const THEME_KEY = "zeros.appearance.theme.v1";
  const ocean = { base: { hue: 220, intensity: 60 }, accent: "auto" as const, contrast: 0.5 };
  const readSaved = (dom: ReturnType<typeof installDom>) => JSON.parse(dom.storage.get(THEME_KEY) ?? "null");

  it("saves on this Mac, outside the synced prefs, with each variant's values", async () => {
    const dom = installDom({ stored: { mode: "dark" } });
    const store = await freshStore();
    await store.saveColorTheme(ocean);
    const { generateTheme } = await import("../theme-generator");
    const dark = generateTheme(ocean, "dark").vars;
    expect(readSaved(dom)).toEqual({ theme: ocean, vars: { dark } });
    expect(Object.fromEntries(dom.style)).toEqual(dark);
    expect(JSON.parse(dom.storage.get(KEY) ?? "{}")).not.toHaveProperty("theme");
    store.setPrefs({ mode: "light" });
    expect(readSaved(dom).vars).toEqual({ dark, light: generateTheme(ocean, "light").vars });
  });

  describe("before the generator loads", () => {
    beforeEach(() => {
      vi.doMock("../theme-generator", () => new Promise(() => {}));
      return () => vi.doUnmock("../theme-generator");
    });

    it("paints the cached values at load", async () => {
      const dom = installDom({ stored: { mode: "dark" } });
      dom.storage.set(THEME_KEY, JSON.stringify({ theme: ocean, vars: { dark: { "--nav-bg": CACHED_DARK } } }));
      const store = await freshStore();
      expect(Object.fromEntries(dom.style)).toEqual({ "--nav-bg": CACHED_DARK });
      expect(store.getColorThemeState().theme).toEqual(ocean);
    });

    it("drops a cache holding anything but plain colours", async () => {
      const dom = installDom({ stored: { mode: "dark" } });
      dom.storage.set(
        THEME_KEY,
        JSON.stringify({ theme: ocean, vars: { dark: { "--nav-bg": CACHED_DARK, "--bg1": "url(x)" } } }),
      );
      await freshStore();
      expect(dom.style.size).toBe(0);
    });
  });

  it("keeps a session theme out of storage and goes back to the saved one", async () => {
    const dom = installDom({ stored: { mode: "dark" } });
    const store = await freshStore();
    await store.saveColorTheme(ocean);
    const saved = Object.fromEntries(dom.style);
    await store.setColorTheme({ base: { hue: 30, intensity: 90 }, accent: "auto", contrast: 0.5 });
    expect(readSaved(dom).theme).toEqual(ocean);
    expect(store.getColorThemeState().saved).toBe(false);
    expect(Object.fromEntries(dom.style)).not.toEqual(saved);
    await store.setColorTheme(null);
    expect(Object.fromEntries(dom.style)).toEqual(saved);
    expect(store.getColorThemeState().saved).toBe(true);
  });

  it("resets to the shipped palette but remembers the custom look", async () => {
    const dom = installDom({ stored: { mode: "dark" } });
    const store = await freshStore();
    await store.saveColorTheme(ocean, { custom: ocean });
    await store.saveColorTheme(null);
    expect(dom.style.size).toBe(0);
    expect(store.getColorThemeState().custom).toEqual(ocean);
    expect(readSaved(dom).custom).toEqual(ocean);
  });

  it("keeps the hue at Intensity 0 without painting anything", async () => {
    const dom = installDom({ stored: { mode: "dark" } });
    const store = await freshStore();
    await store.saveColorTheme({ base: { hue: 30, intensity: 0 }, accent: "auto", contrast: 0.5 });
    expect(dom.style.size).toBe(0);
    expect(store.getColorThemeState().theme.base.hue).toBe(30);
  });

  it("follows a theme another window saved", async () => {
    const dom = installDom({ stored: { mode: "dark" } });
    const store = await freshStore();
    await import("../theme-generator");
    dom.storage.set(THEME_KEY, JSON.stringify({ theme: ocean, vars: {} }));
    dom.fireStorage(THEME_KEY);
    await vi.waitFor(() => expect(store.getColorThemeState().theme).toEqual(ocean));
    await vi.waitFor(() => expect(dom.style.size).toBeGreaterThan(0));
  });

  describe("kept in the store", () => {
    const PREFERENCE_KEY = "zeros.appearance.colorTheme";
    const ember = { base: { hue: 20, intensity: 40 }, accent: "#ff8800" as const, contrast: 0.6 }; // check:ui ignore-line -- test data: an accent colour input
    const answer = async (doc: Record<string, unknown>) => {
      const prefs = await import("../../../platform/personal-preferences");
      prefs.acceptPersonalPreferences(doc, prefs.pendingPreferences());
    };

    it("saves the theme for the store without its generated values", async () => {
      installDom({ stored: { mode: "dark" } });
      const store = await freshStore();
      await store.saveColorTheme(ocean, { custom: ember });
      const prefs = await import("../../../platform/personal-preferences");
      expect(prefs.pendingPreferences().get("color_theme")?.value).toEqual({ v: 1, theme: ocean, custom: ember });
      await store.saveColorTheme(null);
      // Back to the shipped palette, remembering the Custom tile's look.
      expect(prefs.pendingPreferences().get("color_theme")?.value).toMatchObject({ v: 1, custom: ember });
    });

    it("paints the paint cache until the store answers, then follows the store", async () => {
      const dom = installDom({ stored: { mode: "dark" } });
      dom.storage.set(THEME_KEY, JSON.stringify({ theme: ocean, vars: { dark: { "--nav-bg": CACHED_DARK } } }));
      const store = await freshStore();
      expect(store.getColorThemeState().theme).toEqual(ocean);
      await import("../theme-generator");
      await answer({ color_theme: { v: 1, theme: ember } });
      await vi.waitFor(() => expect(store.getColorThemeState().theme).toEqual(ember));
      expect(readSaved(dom).theme).toEqual(ember);
      await vi.waitFor(() => expect(readSaved(dom).vars.dark).toBeDefined());
      expect(JSON.parse(dom.storage.get(PREFERENCE_KEY)!)).toEqual({ v: 1, theme: ember });
    });

    it("drops a theme only the paint cache still holds once the store answers without one", async () => {
      const dom = installDom({ stored: { mode: "dark" } });
      dom.storage.set(THEME_KEY, JSON.stringify({ theme: ocean, vars: { dark: { "--nav-bg": CACHED_DARK } } }));
      const store = await freshStore();
      expect(dom.style.size).toBe(1);
      await answer({});
      expect(store.getColorThemeState().theme).not.toEqual(ocean);
      expect(dom.storage.has(THEME_KEY)).toBe(false);
      expect(dom.style.size).toBe(0);
    });

    it("keeps the cached values that match the store's theme at load", async () => {
      vi.doMock("../theme-generator", () => new Promise(() => {}));
      try {
        const dom = installDom({ stored: { mode: "dark" } });
        dom.storage.set(THEME_KEY, JSON.stringify({ theme: ocean, vars: { dark: { "--nav-bg": CACHED_DARK } } }));
        dom.storage.set(PREFERENCE_KEY, JSON.stringify({ v: 1, theme: ocean }));
        await freshStore();
        expect(Object.fromEntries(dom.style)).toEqual({ "--nav-bg": CACHED_DARK });
      } finally {
        vi.doUnmock("../theme-generator");
      }
    });

    it("reads a corrupt or newer-build store value as no saved theme", async () => {
      // A newer build's value shaped like today's, so only its version says it cannot be read.
      for (const value of ["{not json", JSON.stringify({ v: 2, theme: ember })]) {
        const dom = installDom({ stored: { mode: "dark" } });
        const store = await freshStore();
        await import("../theme-generator");
        await answer({ color_theme: { v: 1, theme: ocean } });
        await vi.waitFor(() => expect(store.getColorThemeState().theme).toEqual(ocean));
        // Another window or process left the value in the shared cache.
        dom.storage.set(PREFERENCE_KEY, value);
        dom.fireStorage(PREFERENCE_KEY);
        expect(store.getColorThemeState().theme.base.intensity).toBe(0);
        expect(dom.style.size).toBe(0);
      }
    });

    it("saves a slider drag in the store once: when it ends, pauses, or the window loses focus", async () => {
      const dom = installDom({ stored: { mode: "dark" } });
      const store = await freshStore();
      await import("../theme-generator");
      const prefs = await import("../../../platform/personal-preferences");
      const saves = vi.fn();
      prefs.onPendingPreferences(saves);
      const drag = async (from: number) => {
        for (let hue = from; hue < from + 20; hue += 1)
          await store.saveColorTheme({ ...ember, base: { hue, intensity: 40 } });
      };
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        await drag(10);
        // Painted, and cached for the next launch, on every step.
        expect(store.getColorThemeState().theme.base.hue).toBe(29);
        expect(readSaved(dom).theme.base.hue).toBe(29);
        expect(dom.style.size).toBeGreaterThan(0);
        expect(saves).not.toHaveBeenCalled();
        expect(prefs.preferencesToSend().has("color_theme")).toBe(false);
        // The outbox already holds the latest step, so quitting now loses nothing.
        expect(JSON.parse(dom.storage.get("zeros-personal-preferences-pending")!).color_theme.theme.base.hue).toBe(29);
        store.flushColorThemeSave();
        expect(saves).toHaveBeenCalledOnce();
        expect(prefs.preferencesToSend().get("color_theme")?.value).toMatchObject({ theme: { base: { hue: 29 } } });

        await drag(100);
        vi.advanceTimersByTime(prefs.PREFERENCE_COALESCE_MS - 1);
        expect(saves).toHaveBeenCalledOnce();
        vi.advanceTimersByTime(1);
        expect(saves).toHaveBeenCalledTimes(2);
        expect(prefs.preferencesToSend().get("color_theme")?.value).toMatchObject({ theme: { base: { hue: 119 } } });

        await drag(200);
        dom.fire("blur");
        expect(saves).toHaveBeenCalledTimes(3);
        expect(prefs.preferencesToSend().get("color_theme")?.value).toMatchObject({ theme: { base: { hue: 219 } } });
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps its own unsaved theme on screen when another window writes an older one", async () => {
      const dom = installDom({ stored: { mode: "dark" } });
      const store = await freshStore();
      await import("../theme-generator");
      await store.saveColorTheme(ember);
      const painted = Object.fromEntries(dom.style);
      // Another window's store answer, read before this window's drag was saved.
      dom.storage.set(PREFERENCE_KEY, JSON.stringify({ v: 1, theme: ocean }));
      dom.fireStorage(PREFERENCE_KEY);
      expect(store.getColorThemeState().theme).toEqual(ember);
      expect(Object.fromEntries(dom.style)).toEqual(painted);
    });

    it("caches both variants' values for the next launch when it follows the store behind a session theme", async () => {
      const dom = installDom({ stored: { mode: "dark" } });
      const store = await freshStore();
      await import("../theme-generator");
      await store.setColorTheme({ base: { hue: 300, intensity: 70 }, accent: "auto", contrast: 0.5 });
      await answer({ color_theme: { v: 1, theme: ember } });
      expect(store.getColorThemeState().saved).toBe(false);
      await vi.waitFor(() => expect(readSaved(dom).theme).toEqual(ember));
      expect(Object.keys(readSaved(dom).vars.dark ?? {}).length).toBeGreaterThan(0);
      expect(Object.keys(readSaved(dom).vars.light ?? {}).length).toBeGreaterThan(0);
    });

    it("follows a theme another window saved in the store", async () => {
      const dom = installDom({ stored: { mode: "dark" } });
      const store = await freshStore();
      await import("../theme-generator");
      dom.storage.set(PREFERENCE_KEY, JSON.stringify({ v: 1, theme: ember }));
      dom.fireStorage(PREFERENCE_KEY);
      await vi.waitFor(() => expect(store.getColorThemeState().theme).toEqual(ember));
      await vi.waitFor(() => expect(dom.style.size).toBeGreaterThan(0));
    });
  });
});

