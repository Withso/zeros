import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PERSONAL_PREFERENCE_STORAGE,
  personalPreferencesSchema,
} from "@zeros/protocol/personal-preferences";

const storageKey = PERSONAL_PREFERENCE_STORAGE.terminal_scrollback_bytes;
const MB = 1024 * 1024;

describe("terminal scrollback preference", () => {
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

  it("reads as 2 MB for older settings and for sizes this build doesn't offer", async () => {
    const preference = await import("../terminal-scrollback");
    expect(preference.getTerminalScrollbackBytes()).toBe(2 * MB);
    for (const raw of [String(3 * MB), '"10485760"', "0", "-1", "null", "invalid"]) {
      localStorage.setItem(storageKey, raw);
      expect(preference.getTerminalScrollbackBytes()).toBe(2 * MB);
    }
    localStorage.setItem(storageKey, String(10 * MB));
    expect(preference.getTerminalScrollbackBytes()).toBe(10 * MB);
    expect(personalPreferencesSchema.safeParse({ terminal_scrollback_bytes: "10" }).success).toBe(false);
    expect(personalPreferencesSchema.safeParse({ terminal_scrollback_bytes: 0 }).success).toBe(false);
    expect(personalPreferencesSchema.parse({ terminal_scrollback_bytes: 5 * MB })).toEqual({ terminal_scrollback_bytes: 5 * MB });
  });

  it("persists across reloads, notifies open terminals, and queues the choice for the settings file", async () => {
    let preference = await import("../terminal-scrollback");
    const changed = vi.fn();
    const stop = preference.subscribeTerminalScrollbackBytes(changed);
    preference.setTerminalScrollbackBytes(5 * MB);
    expect(changed).toHaveBeenCalledOnce();
    stop();
    const cache = await import("../../../platform/personal-preferences");
    expect(cache.pendingPreferences().get("terminal_scrollback_bytes")?.value).toBe(5 * MB);
    vi.resetModules();
    preference = await import("../terminal-scrollback");
    expect(preference.getTerminalScrollbackBytes()).toBe(5 * MB);
  });
});
