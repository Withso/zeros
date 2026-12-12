import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { syncPersonalPreferences } from "../preferences";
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
