import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PERSONAL_PREFERENCE_STORAGE, personalPreferencesSchema, readPersonalPreferences } from "@zeros/protocol/personal-preferences";

const plain = { metaKey: false, ctrlKey: false };

describe("Send messages with", () => {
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

  it("is Enter for new users and for a value this build doesn't know", async () => {
    expect((await import("../send-key")).getSendKey()).toBe("enter");
    localStorage.setItem(PERSONAL_PREFERENCE_STORAGE.send_key, '"double-enter"');
    vi.resetModules();
    const { enterSends, getSendKey } = await import("../send-key");
    expect([getSendKey(), enterSends(plain)]).toEqual(["enter", true]);
    expect(personalPreferencesSchema.safeParse({ send_key: "double-enter" }).success).toBe(false);
    expect(readPersonalPreferences({ send_key: "double-enter", follow_up_behavior: "steer" })).toEqual({ preferences: { follow_up_behavior: "steer" }, ignored: ["send_key"] });
  });

  it("keeps ⌘Enter across a reload and stages it for the saved settings", async () => {
    const { enterSends, setSendKey } = await import("../send-key");
    setSendKey("mod-enter");
    expect([enterSends(plain), enterSends({ metaKey: true, ctrlKey: false }), enterSends({ metaKey: false, ctrlKey: true })]).toEqual([false, true, true]);
    const cache = await import("../../../platform/personal-preferences");
    expect(cache.pendingPreferences().get("send_key")?.value).toBe("mod-enter");
    vi.resetModules();
    expect((await import("../send-key")).getSendKey()).toBe("mod-enter");
  });

  it("takes a saved change from elsewhere, but not over a newer choice made here", async () => {
    const { getSendKey, setSendKey } = await import("../send-key");
    const cache = await import("../../../platform/personal-preferences");
    cache.acceptPersonalPreferences({ send_key: "mod-enter" }, new Map());
    expect(getSendKey()).toBe("mod-enter");
    setSendKey("enter");
    cache.acceptPersonalPreferences({ send_key: "mod-enter" }, new Map());
    expect(getSendKey()).toBe("enter");
  });

  it("names the key as this computer's keyboard does", async () => {
    const { sendKeyNames } = await import("../send-key");
    vi.stubGlobal("navigator", { platform: "MacIntel" });
    expect(sendKeyNames("mod-enter")).toMatchObject({ label: "⌘Enter", glyph: "⌘↵", written: "⌘↵", aria: "Meta+Enter" });
    vi.stubGlobal("navigator", { platform: "Win32" });
    expect(sendKeyNames("mod-enter")).toMatchObject({ label: "Ctrl+Enter", glyph: "Ctrl ↵", written: "⌃↵", aria: "Control+Enter" });
    expect(sendKeyNames("enter")).toEqual({ label: "Enter", glyph: "↵", written: "↵", aria: "Enter" });
  });
});
