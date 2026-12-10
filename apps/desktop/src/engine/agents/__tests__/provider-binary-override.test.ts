import { chmodSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  overrideBinaryPath,
  probeOverrideBinaryVersion,
  providerBinaryOverrideInfo,
  resetOverrideBinaryVersionsForTests,
} from "../provider-binary-override";

let dir: string;
const executable = (name: string, body = "#!/bin/sh\necho '1.0.10 (Claude Code)'\n") => {
  const file = path.join(dir, name);
  writeFileSync(file, body);
  chmodSync(file, 0o755);
  return file;
};

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "zeros-binary-override-"));
  resetOverrideBinaryVersionsForTests();
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.useRealTimers();
});

describe("override binary selection", () => {
  it("matches the resolvers: Claude needs an executable file, Codex an existing path", () => {
    const claude = executable("claude");
    const plain = path.join(dir, "plain");
    writeFileSync(plain, "");
    expect(overrideBinaryPath("claude", ` ${claude} `)).toBe(claude);
    expect(overrideBinaryPath("claude", plain)).toBeNull();
    expect(overrideBinaryPath("claude", path.join(dir, "missing"))).toBeNull();
    expect(overrideBinaryPath("codex", plain)).toBe(plain);
    expect(overrideBinaryPath("codex", path.join(dir, "missing"))).toBeNull();
    expect(overrideBinaryPath("claude", undefined)).toBeNull();
    expect(overrideBinaryPath("claude", "  ")).toBeNull();
  });

  it("never reports Cursor, which ignores the executable path", () => {
    const binary = executable("cursor-agent");
    expect(overrideBinaryPath("cursor", binary)).toBeNull();
  });
});

describe("override binary version probe", () => {
  it("runs --version once per path and mtime and reads it from the cache", async () => {
    const binary = executable("claude");
    const run = vi.fn(async () => "1.0.10 (Claude Code)\n");
    expect(await probeOverrideBinaryVersion(binary, { run })).toBe("1.0.10");
    expect(await probeOverrideBinaryVersion(binary, { run })).toBe("1.0.10");
    expect(providerBinaryOverrideInfo(binary, "1.0.40", { run }))
      .toEqual({ source: "override", version: "1.0.10", bundledVersion: "1.0.40" });
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith(binary, ["--version"], expect.any(Number));

    const later = new Date(Date.now() + 60_000);
    utimesSync(binary, later, later);
    run.mockResolvedValueOnce("1.0.41 (Claude Code)");
    expect(await probeOverrideBinaryVersion(binary, { run })).toBe("1.0.41");
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("never blocks: an unknown version reports the override without one and probes in the background", async () => {
    const binary = executable("claude");
    let finish!: (output: string) => void;
    const run = vi.fn(() => new Promise<string>(resolve => { finish = resolve; }));
    expect(providerBinaryOverrideInfo(binary, "1.0.40", { run }))
      .toEqual({ source: "override", bundledVersion: "1.0.40" });
    expect(providerBinaryOverrideInfo(binary, "1.0.40", { run }))
      .toEqual({ source: "override", bundledVersion: "1.0.40" });
    expect(run).toHaveBeenCalledTimes(1);
    finish("1.0.10");
    await probeOverrideBinaryVersion(binary, { run });
    expect(providerBinaryOverrideInfo(binary, null, { run }))
      .toEqual({ source: "override", version: "1.0.10" });
  });

  it("gives up after the timeout and does not respawn a hung binary", async () => {
    vi.useFakeTimers();
    const binary = executable("claude");
    const run = vi.fn(() => new Promise<string>(() => {}));
    const probe = probeOverrideBinaryVersion(binary, { run, timeoutMs: 1_500 });
    await vi.advanceTimersByTimeAsync(1_500);
    expect(await probe).toBeNull();
    expect(await probeOverrideBinaryVersion(binary, { run, timeoutMs: 1_500 })).toBeNull();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("treats unparsable output and a failed run as unknown", async () => {
    const binary = executable("claude");
    expect(await probeOverrideBinaryVersion(binary, { run: async () => "Claude Code (development build)" })).toBeNull();
    resetOverrideBinaryVersionsForTests();
    expect(await probeOverrideBinaryVersion(binary, { run: async () => { throw new Error("exit 1"); } })).toBeNull();
    expect(providerBinaryOverrideInfo(binary, "0.175.0"))
      .toEqual({ source: "override", bundledVersion: "0.175.0" });
  });

  it("probes a real executable", async () => {
    const binary = executable("codex", "#!/bin/sh\necho 'codex-cli 0.170.0'\n");
    expect(await probeOverrideBinaryVersion(binary)).toBe("0.170.0");
    expect(providerBinaryOverrideInfo(binary, "0.175.0"))
      .toEqual({ source: "override", version: "0.170.0", bundledVersion: "0.175.0" });
  });
});
