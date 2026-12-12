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

  describe("two windows", () => {
    const openWindow = async () => {
      vi.resetModules();
      return import("../personal-preferences");
    };
    const FOLLOW_UP = "zeros.followUpBehavior";
    const OPT_OUT = "zeros-analytics:opt-out";
    const revision = (seq: number) => ({ boot: "engine-run", seq });

    it("never erases another window's unsent edit from the shared outbox", async () => {
      const b = await openWindow();
      const a = await openWindow();
      a.writePreferenceCache(FOLLOW_UP, JSON.stringify("steer"));
      b.writePreferenceCache(OPT_OUT, "true");
      b.acceptPersonalPreferences({ analytics_opt_out: true }, b.pendingPreferences());
      // A quits before its edit is sent; the next launch still sends it, and not B's saved one.
      const relaunch = await openWindow();
      expect(relaunch.pendingPreferences().get("follow_up_behavior")?.value).toBe("steer");
      expect(relaunch.pendingPreferences().has("analytics_opt_out")).toBe(false);
    });

    it("ignores a store answer older than one another window applied", async () => {
      const a = await openWindow();
      const b = await openWindow();
      const onChange = vi.fn();
      b.subscribePreferenceCache(FOLLOW_UP, onChange);
      a.acceptPersonalPreferences({ follow_up_behavior: "steer" }, new Map(), revision(7));
      // B's read began before A's write was committed, and lands after A's answer.
      b.acceptPersonalPreferences({ follow_up_behavior: "queue" }, new Map(), revision(6));
      expect(b.readPreferenceCache(FOLLOW_UP)).toBe(JSON.stringify("steer"));
      expect(onChange).not.toHaveBeenCalled();
      b.acceptPersonalPreferences({ follow_up_behavior: "queue" }, new Map(), revision(8));
      expect(b.readPreferenceCache(FOLLOW_UP)).toBe(JSON.stringify("queue"));
      // A new engine run starts its count again; its answers are not held back by the last run's.
      b.acceptPersonalPreferences({}, new Map(), { boot: "next-run", seq: 1 });
      expect(b.readPreferenceCache(FOLLOW_UP)).toBeNull();
    });

    it("keeps showing a window's own unsaved edit over an answer another window wrote", async () => {
      const a = await openWindow();
      const b = await openWindow();
      a.writePreferenceCache(FOLLOW_UP, JSON.stringify("steer"));
      const sent = a.preferencesToSend();
      b.acceptPersonalPreferences({ follow_up_behavior: "queue" }, new Map(), revision(3));
      expect(a.readPreferenceCache(FOLLOW_UP)).toBe(JSON.stringify("steer"));
      a.acceptPersonalPreferences({ follow_up_behavior: "steer" }, sent, revision(4));
      expect(b.readPreferenceCache(FOLLOW_UP)).toBe(JSON.stringify("steer"));
    });

    it("sends another window's edit it found at load only while that window has not saved or replaced it", async () => {
      const a = await openWindow();
      a.writePreferenceCache(FOLLOW_UP, JSON.stringify("steer"));
      const b = await openWindow();
      expect(b.preferencesToSend().get("follow_up_behavior")?.value).toBe("steer");
      a.writePreferenceCache(FOLLOW_UP, JSON.stringify("queue"));
      expect(b.preferencesToSend().has("follow_up_behavior")).toBe(false);
      expect(b.readPreferenceCache(FOLLOW_UP)).toBe(JSON.stringify("queue"));
    });

    it("holds a burst of edits for one save and keeps it through a quit", async () => {
      vi.useFakeTimers();
      try {
        const a = await openWindow();
        const notified = vi.fn();
        a.onPendingPreferences(notified);
        for (const mode of ["queue", "steer", "queue", "steer"])
          a.writePreferenceCache(FOLLOW_UP, JSON.stringify(mode), { coalesce: true });
        expect(a.readPreferenceCache(FOLLOW_UP)).toBe(JSON.stringify("steer"));
        expect(a.preferencesToSend().size).toBe(0);
        expect(notified).not.toHaveBeenCalled();
        // Quitting mid-burst: the next launch sends the last value.
        const relaunch = await openWindow();
        expect(relaunch.preferencesToSend().get("follow_up_behavior")?.value).toBe("steer");
        vi.advanceTimersByTime(a.PREFERENCE_COALESCE_MS - 1);
        expect(notified).not.toHaveBeenCalled();
        vi.advanceTimersByTime(1);
        expect(notified).toHaveBeenCalledOnce();
        expect(a.preferencesToSend().get("follow_up_behavior")?.value).toBe("steer");
        a.writePreferenceCache(FOLLOW_UP, JSON.stringify("queue"), { coalesce: true });
        a.flushPreferenceWrites();
        expect(notified).toHaveBeenCalledTimes(2);
        expect(a.preferencesToSend().get("follow_up_behavior")?.value).toBe("queue");
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
