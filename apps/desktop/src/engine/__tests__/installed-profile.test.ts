import { mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { runProfileCommand, resolveProfileRoot } from "../profile-launcher";
import * as ownership from "../profile-owner";
import { appIdentity, zerosChannelDataDir, zerosDataDir, zerosStateRoot, zerosWorkspacesRoot } from "../db/paths";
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

  it("starts CLI-first with the same isolated project and public account configuration as its desktop", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "zeros-cli-")));
    onTestFinished(() => rmSync(home, { recursive: true, force: true }));
    packaged();
    vi.stubEnv("HOME", home);
    vi.stubEnv("ZEROS_CONTROL_PLANE_URL", "https://other.example");
    vi.stubEnv("ZEROS_REQUIRE_ACCOUNT", "0");
    vi.stubEnv("ZEROS_ACCOUNT_JWT_AUD", undefined);
    const root = resolveProfileRoot(undefined, () => "/other");
    const baked = { ZEROS_CONTROL_PLANE_URL: "https://dev-api.zeros.build/p/zd-2/0123456789ab",
      ZEROS_REQUIRE_ACCOUNT: "1", ZEROS_ACCOUNT_JWT_AUD: "https://dev-api.zeros.build" };
    vi.stubGlobal("__ZEROS_INSTALLED_DEV_ENGINE__", baked);
    const claim = vi.spyOn(ownership, "claimProfile").mockImplementation(() => { throw new Error("at claim"); });
    onTestFinished(() => claim.mockRestore());
    const start = () => runProfileCommand("start", { root, port: 31000, portStart: 31000, portSpan: 8, allowUserFile: false });
    await expect(start()).rejects.toThrow("at claim");
    for (const [name, value] of Object.entries(baked)) expect(process.env[name]).toBe(value);
    expect(statSync(root).isDirectory()).toBe(true);
    expect(realpathSync(root)).toBe(join(home, ".zeros-dev-_installed", "default-project"));
    vi.stubGlobal("__ZEROS_INSTALLED_DEV_ENGINE__", undefined);
    await expect(start()).rejects.toThrow(/configuration/);
    expect(claim).toHaveBeenCalledTimes(1);
  });

  it("serves only the installed profile when its engine is run by hand", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "zeros-cli-")));
    onTestFinished(() => rmSync(home, { recursive: true, force: true }));
    packaged();
    vi.stubEnv("HOME", home);
    const installed = zerosDataDir();
    vi.stubEnv("ZEROS_CHANNEL", undefined);
    const argv = process.argv;
    process.argv = ["node", "cli.ts", "serve"];
    const claim = vi.spyOn(ownership, "claimProfile").mockImplementation(() => { throw new Error("at claim"); });
    const exited = new Promise(resolve => vi.spyOn(process, "exit").mockImplementation(code => resolve(code) as never));
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    onTestFinished(() => { process.argv = argv; vi.restoreAllMocks(); });
    await import("../../cli");
    expect(await exited).toBe(1);
    expect(claim.mock.calls.map(([directory]) => directory)).toEqual([installed]);
  });

  it.each(["", "preview-abc"])("separates installed Dev and hosted Dev storage for instance '%s'", slug => {
    packaged();
    vi.stubEnv("ZEROS_INSTANCE", slug);
    const roots = () => [zerosDataDir(), appIdentity(), zerosStateRoot(), zerosWorkspacesRoot()];
    const installed = roots();
    expect(installed[0]).not.toBe(zerosChannelDataDir());
    vi.stubGlobal("__ZEROS_INSTALLED_DEV_PROFILE__", false);
    const hosted = roots();
    for (const root of installed) expect(hosted).not.toContain(root);
    vi.stubEnv("ZEROS_INSTANCE", "_installed" + (slug && "." + slug));
    for (const root of installed) expect(roots()).not.toContain(root);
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
