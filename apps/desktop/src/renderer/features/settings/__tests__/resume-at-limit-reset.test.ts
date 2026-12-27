import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PERSONAL_PREFERENCE_STORAGE,
  personalPreferencesSchema,
} from "@zeros/protocol/personal-preferences";

const storageKey = PERSONAL_PREFERENCE_STORAGE.resume_at_limit_reset;

describe("resume chats when usage limits reset", () => {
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
    const preference = await import("../resume-at-limit-reset");
    expect(preference.getResumeAtLimitReset()).toBe(false);
    for (const raw of ["false", '"true"', "1", "null", "invalid"]) {
      localStorage.setItem(storageKey, raw);
      expect(preference.getResumeAtLimitReset()).toBe(false);
    }
    localStorage.setItem(storageKey, "true");
    expect(preference.getResumeAtLimitReset()).toBe(true);
    expect(personalPreferencesSchema.safeParse({ resume_at_limit_reset: "true" }).success).toBe(false);
    expect(personalPreferencesSchema.parse({ resume_at_limit_reset: true })).toEqual({ resume_at_limit_reset: true });
  });

  it("persists across reloads, queues the choice for the settings file, and reads a removed key as off", async () => {
    let preference = await import("../resume-at-limit-reset");
    preference.setResumeAtLimitReset(true);
    let cache = await import("../../../platform/personal-preferences");
    expect(cache.pendingPreferences().get("resume_at_limit_reset")?.value).toBe(true);
    vi.resetModules();
    preference = await import("../resume-at-limit-reset");
    expect(preference.getResumeAtLimitReset()).toBe(true);
    preference.setResumeAtLimitReset(false);
    cache = await import("../../../platform/personal-preferences");
    expect(cache.pendingPreferences().get("resume_at_limit_reset")?.value).toBe(false);
    cache.acceptPersonalPreferences({ resume_at_limit_reset: true }, cache.pendingPreferences());
    expect(preference.getResumeAtLimitReset()).toBe(true);
    cache.acceptPersonalPreferences({}, new Map());
    expect(preference.getResumeAtLimitReset()).toBe(false);
  });
});
