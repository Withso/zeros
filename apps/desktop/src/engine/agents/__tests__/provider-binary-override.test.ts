import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearVersionCache } from "../probes";
import {
  disposeOverrideVersionProbes,
  overrideBinaryPath,
  probeOverrideBinaryVersion,
  providerBinaryOverrideInfo,
  runVersionCommand,
} from "../provider-binary-override";

let dir: string;
const executable = (name: string, body = "#!/bin/sh\necho '1.0.10 (Claude Code)'\n") => {
  const file = path.join(dir, name);
  writeFileSync(file, body);
  chmodSync(file, 0o755);
  return file;
};
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  // An unreaped zombie still answers signal 0 in containers without an init.
  const stat = `/proc/${pid}/stat`;
  return !existsSync(stat) || !/^\d+ \(.*\) Z/.test(readFileSync(stat, "utf8"));
};

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "zeros-binary-override-"));
  clearVersionCache();
});
afterEach(() => {
  disposeOverrideVersionProbes();
  rmSync(dir, { recursive: true, force: true });
  vi.useRealTimers();
  vi.unstubAllEnvs();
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
    expect(overrideBinaryPath("cursor", executable("cursor-agent"))).toBeNull();
  });
});

describe("override binary version probe", () => {
  it("runs --version once per binary identity", async () => {
    const binary = executable("claude");
    const run = vi.fn(async () => ({ exitCode: 0, stdout: "1.0.10 (Claude Code)\n" }));
    expect(await probeOverrideBinaryVersion(binary, { run })).toBe("1.0.10");
    expect(await providerBinaryOverrideInfo(binary, "process-exited", "1.0.40", { run }))
      .toEqual({ source: "override", cause: "process-exited", version: "1.0.10", bundledVersion: "1.0.40" });
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith(binary, ["--version"], expect.objectContaining({ timeoutMs: 2_000 }));
  });

  it("probes again when a binary is replaced under a pinned mtime", async () => {
    // npm tarballs carry a fixed 1985 mtime.
    const pinned = new Date("1985-10-26T08:15:00Z");
    const binary = executable("codex", "#!/bin/sh\necho 'codex-cli 0.170.0'\n");
    utimesSync(binary, pinned, pinned);
    const run = vi.fn(async () => ({ exitCode: 0, stdout: "codex-cli 0.170.0" }));
    expect(await probeOverrideBinaryVersion(binary, { run })).toBe("0.170.0");
    writeFileSync(binary, "#!/bin/sh\necho 'codex-cli 0.175.0' # upgraded\n");
    utimesSync(binary, pinned, pinned);
    run.mockResolvedValueOnce({ exitCode: 0, stdout: "codex-cli 0.175.0" });
    expect(await probeOverrideBinaryVersion(binary, { run })).toBe("0.175.0");
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("lets a failure that beats the probe wait for it", async () => {
    const binary = executable("claude");
    let finish!: (output: string) => void;
    const run = vi.fn(() => new Promise<{ exitCode: number; stdout: string }>(resolve => {
      finish = stdout => resolve({ exitCode: 0, stdout });
    }));
    void probeOverrideBinaryVersion(binary, { run });
    const info = providerBinaryOverrideInfo(binary, "cli_version_too_old", "1.0.40", { run });
    finish("1.0.10");
    expect(await info).toEqual({ source: "override", cause: "cli_version_too_old", version: "1.0.10", bundledVersion: "1.0.40" });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("gives up after the timeout and does not respawn a hung binary", async () => {
    vi.useFakeTimers();
    const binary = executable("claude");
    const run = vi.fn(() => new Promise<never>(() => {}));
    const probe = probeOverrideBinaryVersion(binary, { run, timeoutMs: 1_500 });
    await vi.advanceTimersByTimeAsync(1_500);
    expect(await probe).toBeNull();
    expect(await providerBinaryOverrideInfo(binary, "process-exited", "1.0.40", { run, timeoutMs: 1_500 }))
      .toEqual({ source: "override", cause: "process-exited", bundledVersion: "1.0.40" });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("reads stdout before stderr, so a wrapper's interpreter warning is not the version", async () => {
    const binary = executable("codex");
    expect(await probeOverrideBinaryVersion(binary, {
      run: async () => ({ exitCode: 0, stdout: "codex-cli 0.170.0\n", stderr: "warning: node v18.17.0 is deprecated" }),
    })).toBe("0.170.0");
    clearVersionCache();
    expect(await probeOverrideBinaryVersion(binary, {
      run: async () => ({ exitCode: 0, stdout: "", stderr: "claude 1.0.10" }),
    })).toBe("1.0.10");
  });

  it("reads a v prefix and treats unparsable output or a failed run as unknown", async () => {
    const binary = executable("claude");
    expect(await probeOverrideBinaryVersion(binary, { run: async () => ({ exitCode: 0, stdout: "claude v1.2.3" }) })).toBe("1.2.3");
    clearVersionCache();
    expect(await probeOverrideBinaryVersion(binary, { run: async () => ({ exitCode: 0, stdout: "Claude Code (development build)" }) })).toBeNull();
    clearVersionCache();
    expect(await probeOverrideBinaryVersion(binary, { run: async () => ({ exitCode: 1, stdout: "1.0.10" }) })).toBeNull();
    clearVersionCache();
    expect(await probeOverrideBinaryVersion(binary, { run: async () => { throw new Error("spawn EACCES"); } })).toBeNull();
  });
});

describe.skipIf(process.platform === "win32")("real version command", () => {
  it("runs with only PATH and HOME in a neutral directory", async () => {
    vi.stubEnv("ZEROS_LOCAL_WS_TOKEN", "fixture-engine-token");
    const binary = executable("claude",
      "#!/bin/sh\necho 'warning: node v18.17.0' >&2\necho \"v1.0.10 token=${ZEROS_LOCAL_WS_TOKEN:-none} cwd=$(pwd -P)\"\n");
    const { exitCode, stdout } = await runVersionCommand(binary, ["--version"], { timeoutMs: 5_000, pathValue: "/usr/bin:/bin" });
    expect(exitCode).toBe(0);
    expect(stdout).toContain("token=none");
    expect(stdout).toContain(`cwd=${realpathSync(tmpdir())}`);
    expect(await probeOverrideBinaryVersion(binary)).toBe("1.0.10");
  });

  it("kills the whole process group on timeout", async () => {
    const pidFile = path.join(dir, "child.pid");
    // A wrapper that leaves its real child running, like the npm codex shim.
    const binary = executable("codex", `#!/bin/sh\nsleep 30 &\necho $! > '${pidFile}'\nwait\n`);
    await expect(runVersionCommand(binary, ["--version"], { timeoutMs: 300 })).rejects.toThrow(/timed out/);
    await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true));
    const child = Number(readFileSync(pidFile, "utf8"));
    await vi.waitFor(() => expect(alive(child)).toBe(false));
  });

  it("stops a running probe at engine shutdown", async () => {
    const pidFile = path.join(dir, "probe.pid");
    const binary = executable("claude", `#!/bin/sh\necho $$ > '${pidFile}'\nexec sleep 30\n`);
    const run = runVersionCommand(binary, ["--version"], { timeoutMs: 30_000 });
    await vi.waitFor(() => expect(existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "").toBe(true));
    disposeOverrideVersionProbes();
    expect((await run).exitCode).toBeNull();
    expect(alive(Number(readFileSync(pidFile, "utf8")))).toBe(false);
  });
});
