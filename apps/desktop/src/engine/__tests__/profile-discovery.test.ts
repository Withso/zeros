import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { discoverProfile, profileIdentity, requireProfileRuntime } from "../profile-discovery";
import { listenForDesktop, connectProfile } from "../profile-service";
import { claimProfile } from "../profile-owner";
import { realProfileRoots } from "../db/paths";

// A made-up home needs a short path: Zeros' sockets lie in it.
const shortTemp = process.platform === "win32" ? tmpdir() : "/tmp";

describe.skipIf(process.platform === "win32")("Local service admission", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(shortTemp, "zp-gate-"));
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

  // macOS would put the attachment key in the login Keychain.
  it.runIf(process.platform === "linux")("clears the sockets of engines that crashed, and nothing else", async () => {
    const data = join(home, "fixture"), dir = join(data, "engine-service");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const crashed = join(dir, randomUUID() + ".sock"), kept = join(dir, randomUUID() + ".sock");
    const server = createServer().listen(join(dir, "live"));
    await once(server, "listening");
    renameSync(join(dir, "live"), crashed);
    server.close();
    writeFileSync(kept, "not a socket");
    const owner = claimProfile(data, "service");
    try {
      const endpoint = await discoverProfile(home, owner.bootId, true, owner);
      endpoint.key.fill(0);
      expect(existsSync(crashed)).toBe(false);
      expect(existsSync(kept)).toBe(true);
    } finally { owner.release(); }
  });

  it.runIf(process.platform === "linux")("attaches in both directions across the bridge bump without retiring a working v22 owner", async () => {
    const data = join(home, "fixture");
    mkdirSync(data, { mode: 0o700 });
    const owner = claimProfile(data, "service");
    try {
      for (const previousOwner of [true, false]) {
        const endpoint = await discoverProfile(home, owner.bootId, true, owner);
        const shutdown = vi.fn();
        const server = await listenForDesktop(previousOwner ? { ...endpoint, protocol: 22 } : endpoint, owner, {
          port: 24293, instance: "fixture", isIdle: () => false, shutdown, attach: () => ({ accept() {}, detach() {} }),
        });
        try {
          const client = await discoverProfile(home, owner.bootId, true);
          const attached = await connectProfile(previousOwner ? client : { ...client, protocol: 22 }, "attach");
          attached.close();
          expect(attached.ready.protocol).toBe(22);
          expect(shutdown).not.toHaveBeenCalled();
        } finally { await server.close(); }
      }
    } finally { owner.release(); }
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
