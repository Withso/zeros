import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PERSONAL_PREFERENCE_STORAGE,
  personalPreferencesSchema,
} from "@zeros/protocol/personal-preferences";

const storageKey = PERSONAL_PREFERENCE_STORAGE.show_all_steps;

describe("show all steps preference", () => {
  beforeEach(() => {
    vi.resetModules();
    const values = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("is off by default, for older settings and anything but an explicit true", async () => {
    const preference = await import("../show-all-steps");
    expect(preference.getShowAllSteps()).toBe(false);
    for (const raw of ["false", '"true"', "1", "null", "invalid"]) {
      localStorage.setItem(storageKey, raw);
      expect(preference.getShowAllSteps()).toBe(false);
    }
    localStorage.setItem(storageKey, "true");
    expect(preference.getShowAllSteps()).toBe(true);
    expect(personalPreferencesSchema.safeParse({ show_all_steps: "true" }).success).toBe(false);
    expect(personalPreferencesSchema.parse({ show_all_steps: true })).toEqual({ show_all_steps: true });
  });

  it("persists across reloads, queues the choice for the settings file, and reads a removed key as off", async () => {
    let preference = await import("../show-all-steps");
    preference.setShowAllSteps(true);
    let cache = await import("../../../platform/personal-preferences");
    expect(cache.pendingPreferences().get("show_all_steps")?.value).toBe(true);
    vi.resetModules();
    preference = await import("../show-all-steps");
    expect(preference.getShowAllSteps()).toBe(true);
    preference.setShowAllSteps(false);
    cache = await import("../../../platform/personal-preferences");
    expect(cache.pendingPreferences().get("show_all_steps")?.value).toBe(false);
    cache.acceptPersonalPreferences({ show_all_steps: true }, cache.pendingPreferences());
    expect(preference.getShowAllSteps()).toBe(true);
    cache.acceptPersonalPreferences({}, new Map());
    expect(preference.getShowAllSteps()).toBe(false);
  });
});
