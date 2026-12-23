// Regression for the "Cursor committed in the wrong repo" bug (2026-06-20).
//
// The Cursor host is ONE shared Node subprocess for every session/worktree, so
// its process.cwd() can't be any session's dir. @cursor/sdk's local executor
// roots shells at `local.cwd ?? process.cwd()` — so if the host inherited the
// ENGINE's cwd (the default with no `cwd` on spawn), a missing per-agent cwd
// would run `git commit` inside Zeros' OWN repo. These tests pin that the host
// is anchored at a neutral, non-repo dir instead, so that fallback is harmless.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { ChildProcess } from "node:child_process";

const { spawnSpy } = vi.hoisted(() => ({ spawnSpy: vi.fn() }));
vi.mock("node:child_process", async (original) => ({
  ...await original<typeof import("node:child_process")>(),
  spawn: spawnSpy,
}));

import {
  formatHostStderrLines,
  resolveHostCwd,
  spawnSubprocessTransport,
} from "../host-client";
import type {
  BoundaryProcess,
  PreparedBoundary,
  TerritoryGeneration,
} from "../../../../containment/types";

/** Minimal ChildProcess stand-in: only the members touched right after spawn. */
function fakeChild() {
  const stream = () => ({ setEncoding: vi.fn(), on: vi.fn() });
  return {
    pid: 43_210,
    stdout: stream(),
    stderr: stream(),
    stdin: { write: vi.fn(), end: vi.fn(), destroyed: false },
    on: vi.fn(),
    kill: vi.fn(),
    killed: false,
  };
}

describe("resolveHostCwd", () => {
  const saved = process.env.ZEROS_CURSOR_HOST_CWD;
  afterEach(() => {
    if (saved === undefined) delete process.env.ZEROS_CURSOR_HOST_CWD;
    else process.env.ZEROS_CURSOR_HOST_CWD = saved;
  });

  it("defaults to an empty folder of Zeros', never the engine's process.cwd()", () => {
    delete process.env.ZEROS_CURSOR_HOST_CWD;
    const dir = resolveHostCwd();
    expect(path.dirname(dir)).toBe(path.join(fs.realpathSync(process.env.ZEROS_DATA_DIR!), "private"));
    expect(fs.readdirSync(dir)).toEqual([]);
    expect(resolveHostCwd()).toBe(dir);
    expect(resolveHostCwd(false)).toBe(os.tmpdir());
    expect(dir).not.toBe(process.cwd());
  });

  it("honours a ZEROS_CURSOR_HOST_CWD override", () => {
    process.env.ZEROS_CURSOR_HOST_CWD = "/some/neutral/dir";
    expect(resolveHostCwd()).toBe("/some/neutral/dir");
  });
});

describe("spawnSubprocessTransport — host cwd safety", () => {
  const savedScript = process.env.ZEROS_CURSOR_HOST_SCRIPT;
  const savedCwd = process.env.ZEROS_CURSOR_HOST_CWD;

  beforeEach(() => {
    spawnSpy.mockReset().mockImplementation(() => fakeChild());
    delete process.env.ZEROS_CURSOR_HOST_CWD;
    // resolveHostScript() needs an existing file; the script isn't executed
    // because spawn is mocked, so point it at this test file.
    process.env.ZEROS_CURSOR_HOST_SCRIPT = fileURLToPath(import.meta.url);
  });
  afterEach(() => {
    if (savedScript === undefined) delete process.env.ZEROS_CURSOR_HOST_SCRIPT;
    else process.env.ZEROS_CURSOR_HOST_SCRIPT = savedScript;
    if (savedCwd === undefined) delete process.env.ZEROS_CURSOR_HOST_CWD;
    else process.env.ZEROS_CURSOR_HOST_CWD = savedCwd;
  });

  it("spawns the host in the neutral cwd, NOT the engine's process.cwd()", () => {
    spawnSubprocessTransport();

    expect(spawnSpy).toHaveBeenCalledTimes(1);
    const opts = spawnSpy.mock.calls[0][2] as { cwd?: string };
    expect(opts.cwd).toBe(resolveHostCwd());
    // The exact regression: the host must not inherit the engine repo root.
    expect(opts.cwd).not.toBe(process.cwd());
  });

  it("resolves the host executable from the recovered session PATH", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "cursor-refreshed-path-"));
    try {
      const runtime = path.join(root, "recovered-node");
      await writeFile(runtime, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      vi.stubEnv("PATH", "/absent/runtime");
      vi.stubEnv("ZEROS_PTY_HOST_RUNTIME", "recovered-node");
      const boundary = { wrapSpawn: (request: unknown) => request, trackProcess: vi.fn() } as unknown as PreparedBoundary;
      spawnSubprocessTransport({ executionBoundary: boundary, cwd: root, env: { PATH: root } });
      expect(spawnSpy).toHaveBeenCalledWith(runtime, expect.any(Array), expect.objectContaining({ env: { PATH: root } }));
    } finally {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(["personal", "organization"])("preserves %s Local launch args/env/cwd byte for byte", owner => {
    vi.stubEnv("ZEROS_PTY_HOST_RUNTIME", process.execPath);
    vi.stubEnv("ZEROS_PTY_HOST_RUNTIME_ELECTRON", "0");
    try {
      const cwd = `/Users/fixture/${owner}/checkout with spaces`;
      const script = fileURLToPath(import.meta.url);
      const env = { HOME: "/Users/fixture", PATH: "/usr/bin:/bin", HTTPS_PROXY: "http://proxy.fixture:8080", SAFE: "spaces $() \\ literal", CURSOR_RIPGREP_PATH: "/product/rg" };
      const wrapSpawn = vi.fn(request => ({ ...request }));
      const boundary = { status: { backend: "none" }, wrapSpawn, trackProcess: vi.fn(() => ({ stopAndProve: vi.fn() })) } as unknown as PreparedBoundary;
      spawnSubprocessTransport({ executionBoundary: boundary, cwd, env: {
        ...env, ZEROS_RIPGREP_PATH: "/engine-only/rg", ZEROS_ZSR_RIPGREP_PATH: "/old-engine-only/rg",
      } });
      const [command, args, options] = spawnSpy.mock.calls[0]!;
      expect(JSON.stringify({ command, args, env: options.env, cwd: options.cwd })).toBe(JSON.stringify({ command: process.execPath, args: [script], env, cwd }));
      expect(options.stdio).toEqual(["pipe", "pipe", "pipe"]);
      expect(options.detached).toBe(true);
    } finally { vi.unstubAllEnvs(); }
  });

  it("runs a session host through its prepared boundary with no ambient authority", () => {
    const stopAndProve = vi.fn(async () => undefined);
    const tracked = {
      pid: 43_210,
      stdin: null,
      stdout: null,
      stderr: null,
      wait: vi.fn(),
      signal: vi.fn(),
      stopAndProve,
    } as unknown as BoundaryProcess;
    const wrapSpawn = vi.fn((request) => ({
      command: "/product/host-supervisor",
      args: ["--owned-lifecycle"],
      cwd: request.cwd,
      env: { BOOTSTRAP_ONLY: "1" },
      stdio: "pipe" as const,
    }));
    const trackProcess = vi.fn(() => tracked);
    const boundary = {
      generation: "test-generation" as TerritoryGeneration,
      status: {},
      wrapSpawn,
      trackProcess,
    } as unknown as PreparedBoundary;

    const transport = spawnSubprocessTransport({
      executionBoundary: boundary,
      cwd: "/worktree",
      env: {
        HOME: "/user/home",
        SAFE: "visible",
        ZEROS_LOCAL_WS_TOKEN: "engine-secret",
      },
    });

    expect(wrapSpawn).toHaveBeenCalledWith(
      expect.objectContaining({
        command: expect.stringMatching(/^\//),
        cwd: "/worktree",
        env: {
          HOME: "/user/home",
          SAFE: "visible",
        },
      }),
    );
    expect(spawnSpy).toHaveBeenCalledWith(
      "/product/host-supervisor",
      ["--owned-lifecycle"],
      expect.objectContaining({
        cwd: "/worktree",
        env: { BOOTSTRAP_ONLY: "1" },
        detached: true,
      }),
    );
    expect(trackProcess).toHaveBeenCalledWith(
      expect.objectContaining({ pid: 43_210 }) as ChildProcess,
    );

    transport?.dispose();
    expect(stopAndProve).toHaveBeenCalledOnce();
  });

  it("does not force Node proxy behavior on an unrestricted native host", () => {
    const tracked = {
      pid: 43_210,
      stdin: null,
      stdout: null,
      stderr: null,
      wait: vi.fn(),
      signal: vi.fn(),
      stopAndProve: vi.fn(async () => undefined),
    } as unknown as BoundaryProcess;
    const wrapSpawn = vi.fn((request) => ({
      command: request.command,
      args: request.args,
      cwd: request.cwd,
      env: request.env,
      stdio: "pipe" as const,
    }));
    const boundary = {
      generation: "native-generation" as TerritoryGeneration,
      status: { backend: "none" },
      wrapSpawn,
      trackProcess: vi.fn(() => tracked),
    } as unknown as PreparedBoundary;

    spawnSubprocessTransport({
      executionBoundary: boundary,
      cwd: "/worktree",
      env: {
        SAFE: "visible",
        HTTPS_PROXY: "http://proxy.test:8080",
      },
    });

    const request = wrapSpawn.mock.calls[0]?.[0] as {
      env: Record<string, string>;
    };
    expect(request.env).toMatchObject({
      SAFE: "visible",
      HTTPS_PROXY: "http://proxy.test:8080",
    });
    expect(request.env).not.toHaveProperty("NODE_USE_ENV_PROXY");
  });
});

describe("spawnSubprocessTransport — files a host names", () => {
  let root: string;
  beforeEach(async () => {
    spawnSpy.mockReset().mockImplementation(() => fakeChild());
    root = await mkdtemp(path.join(os.tmpdir(), "cursor-named-files-"));
    // Every lookup a named file replaces points somewhere else.
    vi.stubEnv("ZEROS_CURSOR_HOST_SCRIPT", fileURLToPath(import.meta.url));
    vi.stubEnv("ZEROS_PTY_HOST_RUNTIME", process.execPath);
    vi.stubEnv("ZEROS_PTY_HOST_RUNTIME_ELECTRON", "1");
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });
  const boundary = () => ({ wrapSpawn: (request: unknown) => request, trackProcess: vi.fn() }) as unknown as PreparedBoundary;

  it("runs the named script under the named runtime, with the named SDK entry", async () => {
    const script = path.join(root, "cursor-host.cjs"), runtime = path.join(root, "node");
    await writeFile(script, "");
    await writeFile(runtime, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const files = { script, runtime, sdkEntry: path.join(root, "cursor.cjs"), ripgrep: path.join(root, "cursor-rg") };
    expect(spawnSubprocessTransport({ executionBoundary: boundary(), cwd: root, files,
      env: { PATH: "/usr/bin:/bin", ZEROS_CURSOR_SDK_ENTRY: "/elsewhere/sdk.cjs", ELECTRON_RUN_AS_NODE: "1",
        CURSOR_SDK_SANDBOX_BINARY: "/elsewhere/cursorsandbox", CURSOR_TREE_SITTER_VENDOR_DIR: "/elsewhere/vendor" } })).not.toBeNull();
    const [command, args, options] = spawnSpy.mock.calls[0]!;
    expect([command, args]).toEqual([runtime, ["--no-global-search-paths", script]]);
    expect(options.env).toEqual({ PATH: "/usr/bin:/bin", ZEROS_CURSOR_SDK_ENTRY: files.sdkEntry });
  });

  it("starts nothing when the named script or runtime isn't there, or the runtime isn't absolute", async () => {
    const script = path.join(root, "cursor-host.cjs");
    const named = (files: { script: string; runtime: string }) => spawnSubprocessTransport({ executionBoundary: boundary(), cwd: root,
      env: { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin` }, files: { ...files, sdkEntry: "/x/cursor.cjs", ripgrep: "/x/cursor-rg" } });
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(named({ script, runtime: process.execPath })).toBeNull();
    await writeFile(script, "");
    expect(named({ script, runtime: path.join(root, "absent-node") })).toBeNull();
    expect(named({ script, runtime: path.basename(process.execPath) })).toBeNull();
    expect(spawnSpy).not.toHaveBeenCalled();
  });
});

describe("formatHostStderrLines", () => {
  it("tags every line of a chunk exactly once", () => {
    // The host prefixes its own diagnostics; @cursor/sdk's arrive bare. A
    // chunk-level prefix doubled the first and left the rest untagged.
    expect(
      formatHostStderrLines(
        "[cursor-host] ready in 132ms\n" +
          "shell-parser: tree-sitter natives are unavailable\n",
      ),
    ).toEqual([
      "[cursor-host] ready in 132ms",
      "[cursor-host] shell-parser: tree-sitter natives are unavailable",
    ]);
  });

  it("collapses an already-doubled prefix and drops blank lines", () => {
    expect(
      formatHostStderrLines(
        "[cursor-host] [cursor-host] workspace prewarmed in 9670ms\n\n",
      ),
    ).toEqual(["[cursor-host] workspace prewarmed in 9670ms"]);
  });
});
