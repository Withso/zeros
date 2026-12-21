import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveProfileRoot } from "../profile-launcher";
import { zerosStateRoot } from "../db/paths";
import { requireProfileRuntime } from "../profile-discovery";

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
function packaged() {
  Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
  vi.stubGlobal("__ZEROS_INSTALLED_DEV_PROFILE__", true);
  vi.stubEnv("ZEROS_CHANNEL", "dev");
  for (const name of ["ZEROS_HOST_PROFILE", "ZEROS_DEV", "ZEROS_RUNTIME_MODE", "ZEROS_DATA_DIR", "ZEROS_LOCAL_DEVELOPMENT", "ZEROS_INSTANCE"])
    vi.stubEnv(name, undefined);
}
afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("installed Dev profile owner", () => {
  it("admits the packaged engine with normal sign-in and no Local development flags", () => {
    packaged();
    expect(requireProfileRuntime).not.toThrow();
    vi.stubEnv("ZEROS_INSTANCE", "desktop-a");
    expect(requireProfileRuntime).not.toThrow();
    vi.stubGlobal("__ZEROS_INSTALLED_DEV_PROFILE__", false);
    expect(requireProfileRuntime).toThrow();
  });

  it("uses the app's profile root from any CLI working directory", () => {
    packaged();
    const fallback = vi.fn(() => "/unrelated");
    expect(resolveProfileRoot(undefined, fallback)).toBe(zerosStateRoot() + "/default-project");
    expect(fallback).not.toHaveBeenCalled();
    expect(() => resolveProfileRoot("/unrelated", fallback)).toThrow();
    vi.stubGlobal("__ZEROS_INSTALLED_DEV_PROFILE__", false);
    expect(resolveProfileRoot(undefined, fallback)).toBe("/unrelated");
  });

  it.each([
    ["ZEROS_CHANNEL", "stable"], ["ZEROS_CHANNEL", "alpha"], ["ZEROS_INSTANCE", "../app"],
    ["ZEROS_DATA_DIR", "/other-profile"], ["ZEROS_HOST_PROFILE", "/host"],
    ["ZEROS_STATE_ROOT", "/other-state"], ["ZEROS_USER_SETTINGS_DIR", "/other-settings"],
    ["ZEROS_WORKSPACES_DIR", "/other-checkouts"], ["ZEROS_DESIGN_WORKSPACES_DIR", "/other-design"],
    ["ZEROS_LOCAL_DEVELOPMENT", "1"], ["ZEROS_DEV", "1"], ["ZEROS_RUNTIME_MODE", "dev"],
  ])("refuses an inherited %s override", (key, value) => {
    packaged();
    vi.stubEnv(key, value);
    expect(requireProfileRuntime).toThrow();
  });
});
