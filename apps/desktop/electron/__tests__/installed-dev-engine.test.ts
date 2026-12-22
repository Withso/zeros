import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({ installed: true }));
vi.mock("../../shared/installed-dev-profile", () => ({ installedDevProfile: () => native.installed }));
vi.mock("../runtime-mode", () => ({ IS_DEV: false, IS_PACKAGED: true, IS_LOCAL_DEVELOPMENT: false }));
vi.mock("electron", () => ({ app: { getPath: () => process.env.HOME, on: vi.fn(), once: vi.fn() } }));

const home = mkdtempSync(path.join(tmpdir(), "zeros-service-"));
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

it("boots the packaged Dev profile in its stable root even if opened from a repository", async () => {
  vi.stubEnv("HOME", home);
  vi.stubEnv("ZEROS_CHANNEL", "dev");
  const { defaultProjectRoot } = await import("../sidecar");
  expect(defaultProjectRoot()).toBe(path.join(home, ".zeros-dev-_installed", "default-project"));
});
