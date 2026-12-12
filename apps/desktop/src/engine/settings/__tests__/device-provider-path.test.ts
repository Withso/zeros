import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deviceProviderExecutable } from "../device-provider-path";
import { settingsSnapshotPath, writeSettingsSnapshot, writeUnavailableSettingsSnapshot } from "../snapshot";

let device: string;
let workspace: string;
let dataDir: string;
const settings = (path: string) => `[providers.antigravity]\nexecutable_path = "${path}"\n`;
/** The engine publishes This Mac's executable paths; Electron reads them without opening zeros.db. */
const publish = (path: string) => writeSettingsSnapshot({ providers: { antigravity: { executable_path: path } } });

beforeEach(() => {
  device = mkdtempSync(join(tmpdir(), "zeros-provider-device-"));
  workspace = mkdtempSync(join(tmpdir(), "zeros-provider-workspace-"));
  vi.stubEnv("ZEROS_LOCAL_DEVELOPMENT", "0");
  vi.stubEnv("ZEROS_USER_SETTINGS_DIR", device);
  dataDir = mkdtempSync(join(tmpdir(), "zeros-provider-data-"));
  vi.stubEnv("ZEROS_DATA_DIR", dataDir);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(device, { recursive: true, force: true });
  rmSync(workspace, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
});

describe("device provider executable", () => {
  it("ignores a checkout override while resolving native account actions", () => {
    mkdirSync(join(workspace, ".zeros"));
    writeFileSync(join(workspace, ".zeros", "settings.toml"), settings("/checkout/agy"));
    writeFileSync(join(workspace, ".zeros", "settings.local.toml"), settings("/workspace/agy"));
    const cwd = process.cwd();
    try {
      process.chdir(workspace);
      expect(deviceProviderExecutable("antigravity")).toBeUndefined();
      publish("  /device/agy  ");
      expect(deviceProviderExecutable("antigravity")).toBe("/device/agy");
    } finally {
      process.chdir(cwd);
    }
  });

  it("no longer reads settings.toml once the engine stores it", () => {
    writeFileSync(join(device, "settings.toml"), settings("/device/agy"));
    expect(deviceProviderExecutable("antigravity")).toBeUndefined();
  });

  it("honors a managed override before the user override", () => {
    publish("/device/agy");
    writeFileSync(join(device, "settings.managed.toml"), settings("/managed/agy"));
    expect(deviceProviderExecutable("antigravity")).toBe("/managed/agy");
  });

  it("fails closed while the engine reports This Mac's settings as unavailable", () => {
    writeUnavailableSettingsSnapshot();
    expect(() => deviceProviderExecutable("antigravity")).toThrow("Couldn’t read the provider settings.");
  });

  it("fails closed if settings.managed.toml is unreadable", () => {
    writeFileSync(join(device, "settings.managed.toml"), "[providers.antigravity\n");
    expect(() => deviceProviderExecutable("antigravity")).toThrow("Couldn’t read the provider settings.");
  });

  it("fails closed if the published snapshot is unreadable", () => {
    writeFileSync(settingsSnapshotPath(), "{");
    expect(() => deviceProviderExecutable("antigravity")).toThrow("Couldn’t read the provider settings.");
  });
});
