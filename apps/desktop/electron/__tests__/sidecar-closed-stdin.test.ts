import type { ChildProcess } from "node:child_process";
import { errorMonitor } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { EngineAppliedSync } from "../provider-credential-sync";

const home = vi.hoisted(() => ({ dir: "" }));
vi.mock("../runtime-mode", () => ({ IS_DEV: false, IS_PACKAGED: true, IS_LOCAL_DEVELOPMENT: false }));
vi.mock("electron", () => ({
  app: { getPath: () => home.dir, getVersion: () => "0.2.0", on: vi.fn(), once: vi.fn() },
  safeStorage: { isEncryptionAvailable: () => false }, BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock("../github-auth-runtime", () => ({
  githubCredentialStore: { getSelectedMethod: async () => "gh-cli", getSelectedCredential: async () => null },
  agentGitCredentials: { current: () => "zeros", migrate: () => null },
}));
vi.mock("../ipc/events", () => ({ emitEvent: vi.fn() }));

it.skipIf(process.platform === "win32")("handles a credential write after the engine closes stdin but before it exits", { timeout: 30_000 }, async () => {
  home.dir = realpathSync.native(mkdtempSync(join(tmpdir(), "zeros-sidecar-pipe-")));
  vi.stubEnv("HOME", home.dir);
  vi.stubEnv("ZEROS_CHANNEL", "alpha");
  vi.stubEnv("ZEROS_DATA_DIR", join(home.dir, "data"));
  Object.defineProperty(process, "resourcesPath", { value: home.dir, configurable: true });
  // Drain the startup credential before closing the pipe. Stay alive until shutdown.
  writeFileSync(join(home.dir, "zeros-engine"), `#!/bin/sh
while IFS= read -r line; do
  case "$line" in *host.githubCredential*) break ;; esac
done
exec 0<&-
: > closed
exec sleep 15
`, { mode: 0o700 });
  const sends = vi.spyOn(EngineAppliedSync.prototype, "send");
  const { spawnEngine, pushGithubCredentialToEngine, shutdown } = await import("../sidecar");
  const starting = spawnEngine(home.dir).catch(error => error);
  try {
    await vi.waitFor(() => expect(existsSync(join(home.dir, "closed"))).toBe(true), { timeout: 15_000 });
    const child = sends.mock.calls[0]![0] as ChildProcess;
    // Observe the real pipe failure without handling the error on main's behalf.
    const broken = vi.fn();
    child.stdin!.once(errorMonitor, broken);
    const unreadable = join(home.dir, "secrets.json");
    vi.stubEnv("ZEROS_SHARED_SECRETS_DIR", home.dir);
    mkdirSync(unreadable);
    await expect(pushGithubCredentialToEngine()).resolves.toBeUndefined();

    await vi.waitFor(() => expect(broken).toHaveBeenCalledWith(expect.objectContaining({ code: "EPIPE" })));
    expect(child.exitCode).toBeNull();
  } finally {
    shutdown();
    await starting;
    vi.unstubAllEnvs();
    Reflect.deleteProperty(process, "resourcesPath");
    await vi.waitFor(() => rmSync(home.dir, { recursive: true, force: true }), { timeout: 5_000 });
  }
  expect(await starting).toMatchObject({ message: expect.stringContaining("before binding") });
  expect(sends).toHaveBeenCalledTimes(2);
  for (const result of sends.mock.results)
    await expect(result.value).rejects.toThrow("engine connection changed");
});
