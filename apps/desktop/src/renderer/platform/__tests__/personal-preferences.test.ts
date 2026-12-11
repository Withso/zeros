import { beforeEach, describe, expect, it, vi } from "vitest";

describe("personal preference cache and durable outbox", () => {
  beforeEach(() => {
    vi.resetModules();
    const values = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    });
  });
  it("does not let an older file response overwrite an edit made while saving", async () => {
    const prefs = await import("../personal-preferences");
    const key = "zeros.appearance.v2";
    prefs.writePreferenceCache(
      key,
      JSON.stringify({ mode: "dark", codeThemes: {} }),
    );
    const sent = prefs.pendingPreferences();
    prefs.writePreferenceCache(
      key,
      JSON.stringify({ mode: "light", codeThemes: {} }),
    );
    prefs.acceptPersonalPreferences(
      { appearance: { mode: "dark", codeThemes: {} } },
      sent,
    );
    expect(JSON.parse(prefs.readPreferenceCache(key)!)).toMatchObject({
      mode: "light",
    });
    expect(prefs.pendingPreferences().size).toBe(1);
    vi.resetModules();
    const reloaded = await import("../personal-preferences");
    expect(
      reloaded.pendingPreferences().get("appearance")?.value,
    ).toMatchObject({ mode: "light" });
  });
  it("hydrates file edits and deletions without turning them into new writes", async () => {
    const prefs = await import("../personal-preferences");
    const onChange = vi.fn();
    prefs.subscribePreferenceCache("zeros.experimentalFeatures", onChange);
    prefs.acceptPersonalPreferences(
      { experimental: { terminalAgents: true } },
      new Map(),
    );
    expect(onChange).toHaveBeenCalledOnce();
    expect(prefs.pendingPreferences().size).toBe(0);
    prefs.acceptPersonalPreferences({}, new Map());
    expect(prefs.readPreferenceCache("zeros.experimentalFeatures")).toBeNull();
    expect(prefs.pendingPreferences().size).toBe(0);
  });
  it("keeps unrelated navigation and secrets out of the preference migration", async () => {
    localStorage.setItem("zeros-chat-draft", "private text");
    localStorage.setItem("zeros-analytics:opt-out", "true");
    const prefs = await import("../personal-preferences");
    expect(prefs.legacyPersonalPreferences()).toEqual({
      analytics_opt_out: true,
    });
  });
  it("imports the colour theme from its paint cache until it has a cache of its own", async () => {
    const theme = { base: { hue: 220, intensity: 60 }, accent: "auto", contrast: 0.5 };
    localStorage.setItem(
      "zeros.appearance.theme.v1",
      JSON.stringify({ theme, vars: { dark: { "--bg1": "hsl(220 10% 8%)" } } }), // check:ui ignore-line -- test data
    );
    localStorage.setItem("zeros-model-dock", JSON.stringify({ v: 1, entries: [{ agentId: "claude", model: "m" }] }));
    const prefs = await import("../personal-preferences");
    expect(prefs.legacyPersonalPreferences()).toEqual({
      color_theme: { v: 1, theme },
      model_favorites: { v: 2, entries: [{ agentId: "claude", model: "m" }], seeded: [] },
    });
    const own = { v: 1, theme: { ...theme, contrast: 0.7 } };
    localStorage.setItem("zeros.appearance.colorTheme", JSON.stringify(own));
    expect(prefs.legacyPersonalPreferences().color_theme).toEqual(own);
  });
  it("leaves corrupt browser copies out of the import", async () => {
    localStorage.setItem("zeros.appearance.theme.v1", "{not json");
    localStorage.setItem("zeros-model-dock", JSON.stringify({ entries: "none" }));
    localStorage.setItem("zeros-analytics:opt-out", "true");
    const prefs = await import("../personal-preferences");
    expect(prefs.legacyPersonalPreferences()).toEqual({ analytics_opt_out: true });
  });
  it("reads a newer build's value as unset without dropping the others, and says when the store answered", async () => {
    const prefs = await import("../personal-preferences");
    const answered = vi.fn();
    prefs.onPersonalPreferencesAccepted(answered);
    localStorage.setItem("zeros-model-dock", JSON.stringify({ v: 2, entries: [], seeded: [] }));
    prefs.acceptPersonalPreferences(
      { model_favorites: { v: 3, tiles: [] }, analytics_opt_out: true },
      new Map(),
    );
    expect(prefs.readPreferenceCache("zeros-model-dock")).toBeNull();
    expect(prefs.readPreferenceCache("zeros-analytics:opt-out")).toBe("true");
    expect(answered).toHaveBeenCalledOnce();
  });
});

