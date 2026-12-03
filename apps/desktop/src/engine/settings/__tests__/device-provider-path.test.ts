import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deviceProviderExecutable } from "../device-provider-path";

let device: string;
let workspace: string;
const settings = (path: string) => `[providers.antigravity]\nexecutable_path = "${path}"\n`;

beforeEach(() => {
  device = mkdtempSync(join(tmpdir(), "zeros-provider-device-"));
  workspace = mkdtempSync(join(tmpdir(), "zeros-provider-workspace-"));
  vi.stubEnv("ZEROS_LOCAL_DEVELOPMENT", "0");
  vi.stubEnv("ZEROS_USER_SETTINGS_DIR", device);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(device, { recursive: true, force: true });
  rmSync(workspace, { recursive: true, force: true });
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
      writeFileSync(join(device, "settings.toml"), settings("  /device/agy  "));
      expect(deviceProviderExecutable("antigravity")).toBe("/device/agy");
    } finally {
      process.chdir(cwd);
    }
  });

  it("honors a managed override before the user override", () => {
    writeFileSync(join(device, "settings.toml"), settings("/device/agy"));
    writeFileSync(join(device, "settings.managed.toml"), settings("/managed/agy"));
    expect(deviceProviderExecutable("antigravity")).toBe("/managed/agy");
  });

  it.each(["settings.toml", "settings.managed.toml"])("fails closed if %s is unreadable", file => {
    writeFileSync(join(device, file), "[providers.antigravity\n");
    expect(() => deviceProviderExecutable("antigravity")).toThrow("Couldn’t read the provider settings.");
  });
});
