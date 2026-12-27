import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { LATER_PERSONAL_PREFERENCES, personalPreferenceImportFlag, syncPersonalPreferences } from "../preferences";
import { onSettingsCommit, patchSettingsLayer, withSettingsTransaction } from "../store";
import { resumeZerosDbAfterRuntimeHandoff, sealZerosDbForRuntimeHandoff } from "../../db/database";
import { stringify as stringifyToml } from "smol-toml";
import { opSettingsRead, opSettingsWrite } from "../ops";
import { sanitizeLayer } from "../schema";
import { setupFreshSettingsDb } from "./helpers/fresh-settings-db";

setupFreshSettingsDb();

/** The user layer as zeros.db stores it, in TOML form. */
function storedUserLayer(): string {
  return stringifyToml(opSettingsRead("user").doc);
}


describe("personal app preference ownership", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), "zeros-preferences-"));
    process.env.ZEROS_USER_SETTINGS_DIR = root;
  });
  afterEach(() => {
    delete process.env.ZEROS_USER_SETTINGS_DIR;
    rmSync(root, { recursive: true, force: true });
  });
  it("keeps the Mac font through old appearance writes and protects newer formats", () => {
    const code_font = { v: 1, family: "Menlo" };
    syncPersonalPreferences({}, { code_font });
    expect(syncPersonalPreferences({}, { appearance: { mode: "light" } }).code_font).toEqual(code_font);
    expect(syncPersonalPreferences({}, { code_font: null })).not.toHaveProperty("code_font");
    opSettingsWrite("user", { preferences: { code_font: { v: 2, family: "Future" } } });
    expect(syncPersonalPreferences({}, { code_font })).not.toHaveProperty("code_font");
    expect(storedUserLayer()).toContain("Future");
  });

  it("imports existing choices once, with file values winning, and never resurrects deleted preferences", () => {
    opSettingsWrite("user", { preferences: { analytics_opt_out: true } });
    expect(
      syncPersonalPreferences({
        analytics_opt_out: false,
        experimental: { terminalAgents: true },
      }),
    ).toEqual({
      analytics_opt_out: true,
      experimental: { terminalAgents: true },
    });
    syncPersonalPreferences({}, { experimental: null });
    expect(
      syncPersonalPreferences({ experimental: { terminalAgents: true } }),
    ).toEqual({ analytics_opt_out: true });
  });
  it("migrates the retired orka-black appearance mode to dark on import", () => {
    expect(
      syncPersonalPreferences({
        appearance: { mode: "orka-black", codeThemes: {} },
      }),
    ).toEqual({ appearance: { mode: "dark", codeThemes: {} } });
  });
  it("persists automatic update restarts only as a personal app preference", () => {
    expect(syncPersonalPreferences({})).toEqual({});
    expect(
      syncPersonalPreferences({}, { restart_automatically_on_update: true }),
    ).toEqual({ restart_automatically_on_update: true });
    expect(syncPersonalPreferences({})).toEqual({
      restart_automatically_on_update: true,
    });
    expect(storedUserLayer()).toContain(
      "restart_automatically_on_update = true",
    );
    expect(() =>
      syncPersonalPreferences({}, { restart_automatically_on_update: "true" }),
    ).toThrow();
    for (const layer of ["repo", "repo-local", "workspace-local", "team"] as const)
      expect(
        sanitizeLayer(
          { preferences: { restart_automatically_on_update: true } },
          layer,
        ).doc,
      ).toEqual({});
    expect(
      syncPersonalPreferences({}, { restart_automatically_on_update: false }),
    ).toEqual({ restart_automatically_on_update: false });
  });
  it("keeps the in-between messages choice in the user layer, with older files omitting it", () => {
    expect(syncPersonalPreferences({})).toEqual({});
    expect(syncPersonalPreferences({}, { show_in_between_messages: false })).toEqual({ show_in_between_messages: false });
    expect(storedUserLayer()).toContain("show_in_between_messages = false");
    expect(() => syncPersonalPreferences({}, { show_in_between_messages: "off" })).toThrow();
    expect(sanitizeLayer({ preferences: { show_in_between_messages: false } }, "team").doc).toEqual({});
  });
  it("keeps the chat width in the user layer, while older appearance docs stay without one", () => {
    const wide = { appearance: { mode: "dark", codeThemes: {}, chatWidth: "wide" } };
    expect(syncPersonalPreferences({}, wide)).toEqual(wide);
    expect(syncPersonalPreferences({})).toEqual(wide);
    expect(storedUserLayer()).toContain('chatWidth = "wide"');
    expect(() =>
      syncPersonalPreferences({}, { appearance: { mode: "dark", codeThemes: {}, chatWidth: "huge" } }),
    ).toThrow();
    // This older appearance fixture must not gain a width on read.
    const plain = { appearance: { mode: "light", codeThemes: {} } };
    expect(syncPersonalPreferences({}, plain)).toEqual(plain);
  });
  it("replaces one preference object without losing another window's unrelated preference", () => {
    syncPersonalPreferences({
      appearance: { mode: "dark", codeThemes: { dark: "old" } },
      analytics_opt_out: true,
    });
    expect(
      syncPersonalPreferences(
        {},
        { appearance: { mode: "light", codeThemes: {} } },
      ),
    ).toEqual({
      appearance: { mode: "light", codeThemes: {} },
      analytics_opt_out: true,
    });
  });
  it("rejects malformed changes without rewriting the stored layer", () => {
    syncPersonalPreferences({ analytics_opt_out: true });
    const before = storedUserLayer();
    expect(() =>
      syncPersonalPreferences({}, { analytics_opt_out: "yes" }),
    ).toThrow();
    expect(storedUserLayer()).toBe(before);
    for (const layer of [
      "repo",
      "repo-local",
      "workspace-local",
      "team",
    ] as const)
      expect(
        sanitizeLayer({ preferences: { analytics_opt_out: false } }, layer).doc,
      ).toEqual({});
  });
});

describe("This Mac colour theme and model Favorites", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), "zeros-preferences-"));
    process.env.ZEROS_USER_SETTINGS_DIR = root;
  });
  afterEach(() => {
    delete process.env.ZEROS_USER_SETTINGS_DIR;
    rmSync(root, { recursive: true, force: true });
  });

  const ocean = { base: { hue: 220, intensity: 60 }, accent: "auto", contrast: 0.5 };
  const ember = { base: { hue: 20, intensity: 40 }, accent: "#ff8800", contrast: 0.6 }; // check:ui ignore-line -- test data: an accent colour input
  const opus = { agentId: "claude", model: "claude-opus-5-5[1m]" };
  const sol = { agentId: "codex", model: "gpt-6.2-sol" };
  const favorites = { v: 2, entries: [opus, sol], seeded: ["claude", "codex"] };
  /** What the browser held before this build: the paint cache's theme (values included) and the dock. */
  const browser = {
    color_theme: { theme: ocean, custom: ember, vars: { dark: { "--bg1": "hsl(220 10% 8%)" } } }, // check:ui ignore-line -- test data
    model_favorites: favorites,
  };
  const imported = { color_theme: { v: 1, theme: ocean, custom: ember }, model_favorites: favorites };
  const flagsSet = () =>
    withSettingsTransaction((tx) => LATER_PERSONAL_PREFERENCES.map((key) => tx.getFlag(personalPreferenceImportFlag(key))));

  it("imports the browser's copies on the first sync after the update, only once", () => {
    // A store an earlier build filled: preferences_version 1, no flags for the later keys.
    opSettingsWrite("user", { preferences_version: 1, preferences: { analytics_opt_out: true } });
    expect(flagsSet()).toEqual([null, null]);
    expect(syncPersonalPreferences(browser)).toEqual({ analytics_opt_out: true, ...imported });
    expect(flagsSet()).toEqual(["1", "1"]);
    // Cleared later (the shipped palette): the browser's stale copy is not imported again.
    syncPersonalPreferences({}, { color_theme: null });
    expect(syncPersonalPreferences(browser)).toEqual({ analytics_opt_out: true, model_favorites: favorites });
  });

  it("imports them with everything else into a new store and keeps the store's own value over the browser's", () => {
    expect(syncPersonalPreferences(browser)).toEqual(imported);
    expect(flagsSet()).toEqual(["1", "1"]);
    // A store that already holds a theme keeps it; the import fills only what is missing.
    syncPersonalPreferences({}, { color_theme: { v: 1, theme: ember } });
    expect(syncPersonalPreferences(browser).color_theme).toEqual({ v: 1, theme: ember });
  });

  it("round-trips through the This Mac rows and announces the commit", () => {
    const seen: string[][] = [];
    const stop = onSettingsCommit((refs) => seen.push(refs.map((ref) => ref.layer)));
    syncPersonalPreferences({});
    seen.length = 0;
    expect(syncPersonalPreferences({}, { model_favorites: favorites, color_theme: { v: 1, theme: ocean } })).toEqual({
      model_favorites: favorites,
      color_theme: { v: 1, theme: ocean },
    });
    stop();
    expect(seen).toEqual([["user"]]);
    expect(opSettingsRead("user").doc.preferences).toMatchObject({
      model_favorites: favorites,
      color_theme: { v: 1, theme: ocean },
    });
    // Removing the custom look deletes that field, not the theme.
    syncPersonalPreferences({}, { color_theme: { v: 1, theme: ocean, custom: ember } });
    expect(syncPersonalPreferences({}, { color_theme: { v: 1, theme: ocean } }).color_theme).toEqual({ v: 1, theme: ocean });
  });

  it("ignores corrupt browser copies and keeps the readable favorites of a damaged list", () => {
    expect(
      syncPersonalPreferences({
        color_theme: "{not json",
        model_favorites: { entries: [opus, { agentId: "", model: "x" }, 7, opus, sol], seeded: ["claude", 3] },
        analytics_opt_out: "yes",
        show_in_between_messages: false,
      }),
    ).toEqual({
      model_favorites: { v: 2, entries: [opus, sol], seeded: ["claude"] },
      show_in_between_messages: false,
    });
    expect(flagsSet()).toEqual(["1", "1"]);
    expect(syncPersonalPreferences({}, {})).not.toHaveProperty("color_theme");
    expect(() => syncPersonalPreferences({}, { color_theme: { v: 1, theme: { base: "blue" } } })).toThrow();
  });

  it("reads a newer build's values as unset without hiding other preferences, and never overwrites them", () => {
    syncPersonalPreferences({ analytics_opt_out: true });
    const newer = { v: 2, theme: { palette: "aurora" } };
    patchSettingsLayer({ layer: "user" }, { preferences: { color_theme: newer, model_favorites: { v: 3, tiles: [] } } });
    expect(syncPersonalPreferences({})).toEqual({ analytics_opt_out: true });
    expect(syncPersonalPreferences({}, { color_theme: { v: 1, theme: ocean }, model_favorites: favorites })).toEqual({
      analytics_opt_out: true,
    });
    expect(opSettingsRead("user").doc.preferences).toMatchObject({ color_theme: newer, model_favorites: { v: 3 } });
    const sanitized = sanitizeLayer(opSettingsRead("user").doc, "user");
    expect(sanitized.doc.preferences).toEqual({ analytics_opt_out: true });
    expect(sanitized.warnings).toEqual(
      expect.arrayContaining([
        "preferences.color_theme: invalid app preference — ignored",
        "preferences.model_favorites: invalid app preference — ignored",
      ]),
    );
  });

  it("asks the window to retry, rather than answer without its Favorites, while the database is handed off", () => {
    opSettingsWrite("user", { preferences_version: 1, preferences: { analytics_opt_out: true } });
    // Read once so the sealed store can still answer from its cache.
    opSettingsRead("user");
    sealZerosDbForRuntimeHandoff();
    try {
      expect(() => syncPersonalPreferences({ model_favorites: favorites })).toThrow(/hands off/);
      expect(syncPersonalPreferences({})).toEqual({ analytics_opt_out: true });
    } finally {
      resumeZerosDbAfterRuntimeHandoff();
    }
  });
});
