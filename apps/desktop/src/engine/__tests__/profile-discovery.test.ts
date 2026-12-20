import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { profileIdentity, requireProfileRuntime } from "../profile-discovery";
import { realProfileRoots } from "../db/paths";

describe.skipIf(process.platform === "win32")("Local service admission", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "zp-gate-"));
    for (const [key, value] of Object.entries({
      HOME: home, XDG_DATA_HOME: join(home, "xdg"), ZEROS_DEV: "1", ZEROS_CHANNEL: "dev",
      ZEROS_LOCAL_DEVELOPMENT: "1", ZEROS_HOST_PROFILE: "", ZEROS_INSTANCE: "a".repeat(16),
      ZEROS_DATA_DIR: join(home, "fixture"),
    })) vi.stubEnv(key, value);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it("uses the same isolated checkout admission as the desktop", () => {
    expect(requireProfileRuntime).not.toThrow();
    vi.stubEnv("ZEROS_INSTANCE", "hosted");
    expect(requireProfileRuntime).toThrow();
  });

  it("keeps key storage stable across device renumbering but fences the live socket", () => {
    const before = profileIdentity(home, { dev: 1n, ino: 42n });
    const after = profileIdentity(home, { dev: 2n, ino: 42n });
    expect(after.storage).toBe(before.storage);
    expect(after.profile).not.toBe(before.profile);
    expect(profileIdentity(home, { dev: 1n, ino: 43n }).storage).not.toBe(before.storage);
  });

  it("cannot use a real profile through a fixture override or symlink", () => {
    const [stable] = realProfileRoots().profileRoots;
    expect(stable!.startsWith(home)).toBe(true);
    mkdirSync(stable!, { recursive: true });
    symlinkSync(stable!, join(home, "link"));
    for (const override of [stable!, join(home, "link", "subdir")]) {
      vi.stubEnv("ZEROS_DATA_DIR", override);
      expect(requireProfileRuntime).toThrow();
    }
  });

  it.each([
    ["ZEROS_HOST_PROFILE", "/host"], ["ZEROS_CHANNEL", "alpha"], ["ZEROS_CHANNEL", "stable"],
    ["ZEROS_LOCAL_DEVELOPMENT", "0"],
  ])("rejects %s=%s before discovery", (key, value) => {
    vi.stubEnv(key, value);
    expect(requireProfileRuntime).toThrow();
  });
});
