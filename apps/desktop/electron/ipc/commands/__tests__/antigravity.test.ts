import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { IpcMainInvokeEvent } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const deps = vi.hoisted(() => ({
  publicStatus: vi.fn(),
  credentials: vi.fn(),
  select: vi.fn(),
  save: vi.fn(),
  recoveryAvailable: vi.fn(),
  reset: vi.fn(),
  completeGoogleLogin: vi.fn(),
  publish: vi.fn(),
  override: vi.fn(),
  location: vi.fn(),
  resolve: vi.fn(),
  emit: vi.fn(),
  listen: vi.fn(),
  catalog: vi.fn(),
  usage: vi.fn(),
  spawn: vi.fn(),
  openExternal: vi.fn(),
  reveal: vi.fn(),
  openPath: vi.fn(),
}));

vi.mock("../../events", () => ({ emitEvent: deps.emit }));
vi.mock("electron", () => ({
  shell: {
    openExternal: deps.openExternal,
    showItemInFolder: deps.reveal,
    openPath: deps.openPath,
  },
}));
vi.mock("../../../antigravity-credentials", () => ({
  readAntigravityPublicStatus: deps.publicStatus,
  readAntigravityCredentials: deps.credentials,
  selectAntigravityAuth: deps.select,
  saveAntigravityKey: deps.save,
  antigravityCredentialRecoveryAvailable: deps.recoveryAvailable,
  resetAntigravityCredential: deps.reset,
  completeAntigravityGoogleLogin: deps.completeGoogleLogin,
}));
vi.mock("../../../sidecar", () => ({ pushProviderCredentialsToEngine: deps.publish }));
vi.mock("../../../../src/engine/settings/device-provider-path", () => ({ deviceProviderExecutable: deps.override }));
vi.mock("../../../../src/engine/agents/adapters/acp/runtime", () => ({
  acpRuntimeLocation: deps.location,
  resolveAcpRuntime: deps.resolve,
  onAcpInstall: deps.listen,
}));
vi.mock("../../../../src/engine/agents/adapters/antigravity/catalog", () => ({
  AntigravityCatalogError: class extends Error {
    constructor(public reason: string) {
      super("Fixture catalog error");
    }
  },
  readAntigravityCatalog: deps.catalog,
}));
vi.mock("../../../../src/engine/agents/adapters/antigravity/usage", () => ({
  readAntigravityUsage: deps.usage,
}));
vi.mock("../../../../src/engine/agents/adapters/shared/stdio-process", () => ({
  spawnStdioAgent: deps.spawn,
}));

import { antigravitySettings, stopAntigravitySignIn } from "../antigravity";
import { AntigravityCatalogError } from "../../../../src/engine/agents/adapters/antigravity/catalog";

const event = {} as IpcMainInvokeEvent;
const invoke = (input: Record<string, unknown>) => antigravitySettings(input, event);
const revision = "00000000-0000-4000-8000-000000000001";
let root: string;
let executable: string;

function installFixture(version = "1.5.23") {
  writeFileSync(executable, "#!/bin/sh\nexit 0\n");
  chmodSync(executable, 0o700);
  deps.resolve.mockResolvedValue({ executable, version });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(accept => { resolve = accept; });
  return { promise, resolve };
}

function fixtureLoginProcess() {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdin = new PassThrough();
  const writes: string[] = [];
  stdin.on("data", (part: Buffer) => writes.push(part.toString()));
  const exit = deferred<{ code: number | null }>();
  const spawned = deferred<void>();
  const stop = vi.fn(async () => { exit.resolve({ code: null }); });
  deps.spawn.mockImplementation(() => {
    spawned.resolve();
    return { child: { stdout, stderr, stdin }, exited: exit.promise, stop };
  });
  return { stdout, stderr, writes, exit, spawned, stop };
}

beforeEach(() => {
  vi.resetAllMocks();
  deps.listen.mockReturnValue(() => {});
  root = mkdtempSync(path.join(tmpdir(), "zeros-antigravity-ipc-"));
  executable = path.join(root, "agy");
  deps.location.mockReturnValue({ executable });
  deps.publicStatus.mockReturnValue({ method: "cli", keyConfigured: false, revision });
  deps.credentials.mockReturnValue({ method: "cli", revision, keys: {} });
  deps.catalog.mockResolvedValue({ tier: { name: "Google AI Pro", upgradeUri: "https://antigravity.google/g1-upgrade" } });
  deps.usage.mockResolvedValue([{ label: "Gemini 4 · Standard", usedPercent: 25 }]);
});

afterEach(async () => {
  await stopAntigravitySignIn();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe("Antigravity native Settings", () => {
  it("rejects caller-owned launch inputs and malformed key or code inputs", async () => {
    for (const input of [
      { action: "login", executable: "/tmp/untrusted" },
      { action: "login", workspace: "cloud://org/workspace" },
      { action: "login", url: "https://example.test" },
      { action: "login", env: { HOME: "/tmp/untrusted" } },
      { action: "saveKey", key: "invalid\nkey" },
      { action: "saveKey", key: "invalid\0key" },
      { action: "select", method: "unknown" },
      { action: "resetConnection", providerId: "opencode" },
      { action: "submitCode", attemptId: revision, code: "https://example.test/code" },
    ]) {
      await expect(invoke(input)).rejects.toThrow("Invalid Antigravity settings request.");
    }
    expect(deps.resolve).not.toHaveBeenCalled();
    expect(deps.save).not.toHaveBeenCalled();
    expect(deps.spawn).not.toHaveBeenCalled();
  });

  it("reports a scoped unreadable connection without probing an account or resetting it", async () => {
    installFixture();
    deps.publicStatus.mockImplementation(() => { throw new Error("private connection details"); });
    deps.recoveryAvailable.mockReturnValue(true);
    const snapshot = await invoke({ action: "status", includeAccountQuota: true });
    expect(snapshot).toMatchObject({ method: null, keyConfigured: false, status: "unavailable", credentialRecovery: true });
    expect(JSON.stringify(snapshot)).not.toContain("private connection details");
    expect(deps.catalog).not.toHaveBeenCalled();
    expect(deps.usage).not.toHaveBeenCalled();
    expect(deps.reset).not.toHaveBeenCalled();
  });

  it("republishes the exact device selection after explicit recovery", async () => {
    deps.recoveryAvailable.mockReturnValue(true);
    deps.reset.mockReturnValue(true);
    await invoke({ action: "resetConnection" });
    expect(deps.reset).toHaveBeenCalledExactlyOnceWith();
    expect(deps.publish).toHaveBeenCalledOnce();
    expect(deps.select).not.toHaveBeenCalled();
    expect(deps.spawn).not.toHaveBeenCalled();
  });

  it("keeps a repaired credential when recovery is requested with stale status", async () => {
    deps.recoveryAvailable.mockReturnValueOnce(false).mockReturnValueOnce(true);
    deps.reset.mockReturnValue(false);
    await invoke({ action: "resetConnection" });
    expect(deps.reset).not.toHaveBeenCalled();
    await invoke({ action: "resetConnection" });
    expect(deps.reset).toHaveBeenCalledOnce();
    expect(deps.publish).not.toHaveBeenCalled();
  });

  it("offers the managed install without downloading from status or Finder", async () => {
    expect(await invoke({ action: "status" })).toMatchObject({
      version: null, installAvailable: true,
    });
    await expect(invoke({ action: "reveal" })).rejects.toThrow();
    expect(deps.resolve).not.toHaveBeenCalled();
    deps.resolve.mockResolvedValue({ executable, version: "1.5.23" });
    const off = vi.fn();
    deps.listen.mockImplementationOnce(listener => {
      listener("antigravity", 40);
      return off;
    });
    await invoke({ action: "install" });
    expect(deps.emit).toHaveBeenCalledWith("antigravity-install-progress", 40);
    expect(off).toHaveBeenCalledOnce();
    expect(deps.resolve).toHaveBeenCalledOnce();
  });

  it("rejects relative device overrides before executing a probe", async () => {
    deps.override.mockReturnValue("relative/agy");
    expect(await invoke({ action: "status" })).toMatchObject({
      runtimeError: expect.stringContaining("absolute"),
    });
    expect(deps.resolve).not.toHaveBeenCalled();
  });

  it.each(["cli", "google"])("keeps the %s account and plan when quota is unavailable", async method => {
    installFixture();
    vi.stubEnv("GEMINI_API_KEY", "ambient-fixture");
    deps.publicStatus.mockReturnValue({ method, keyConfigured: true, revision });
    deps.credentials.mockReturnValue({ method, revision, keys: {} });
    deps.usage.mockRejectedValue(new Error("private provider response"));
    const snapshot = await invoke({ action: "status", includeAccountQuota: true });
    expect(snapshot).toMatchObject({
      method, keyConfigured: true, status: "connected", plan: "Google AI Pro",
      upgrade: true, limits: [], usageError: "Couldn’t load usage limits. Try Refresh.",
    });
    expect(deps.catalog.mock.calls[0][0].env).not.toHaveProperty("GEMINI_API_KEY");
    expect(deps.credentials).not.toHaveBeenCalled();
    expect(JSON.stringify(snapshot)).not.toContain("private provider response");
    expect(JSON.stringify(snapshot)).not.toContain("https://");
  });

  it("leaves API-key validation separate from the Google account and only passes the saved key to that probe", async () => {
    installFixture();
    const key = "fixture-api-value";
    deps.publicStatus.mockReturnValue({ method: "apiKey", keyConfigured: true, revision });
    deps.credentials.mockReturnValue({ method: "api-key", revision, keys: { "gemini-api-key": key } });
    const snapshot = await invoke({ action: "status", includeAccountQuota: true });
    expect(snapshot).toMatchObject({ method: "apiKey", keyConfigured: true });
    expect(snapshot).not.toHaveProperty("plan");
    expect(snapshot).not.toHaveProperty("upgrade");
    expect(deps.catalog.mock.calls[0][0].env.GEMINI_API_KEY).toBe(key);
    expect(deps.usage).not.toHaveBeenCalled();
    expect(JSON.stringify(snapshot)).not.toContain(key);
  });

  it("reports a refused API key without retrying the native Google session", async () => {
    installFixture();
    deps.publicStatus.mockReturnValue({ method: "apiKey", keyConfigured: true, revision });
    deps.credentials.mockReturnValue({ method: "api-key", revision, keys: { "gemini-api-key": "fixture-api-value" } });
    deps.catalog.mockRejectedValue(new AntigravityCatalogError("authenticationRequired"));
    expect(await invoke({ action: "status" })).toMatchObject({
      method: "apiKey", keyConfigured: true, status: "unavailable",
      accountError: "Couldn’t use the saved API key.",
    });
    expect(deps.catalog).toHaveBeenCalledOnce();
    expect(deps.usage).not.toHaveBeenCalled();
  });

  it("saves or removes a key without selecting a different sign-in method", async () => {
    await invoke({ action: "saveKey", key: " temporary-fixture " });
    await invoke({ action: "saveKey", key: null });
    expect(deps.save.mock.calls).toEqual([["temporary-fixture"], [null]]);
    expect(deps.select).not.toHaveBeenCalled();
    expect(deps.publish).toHaveBeenCalledTimes(2);
  });

  it("preserves the existing device settings file when opening it a second time", async () => {
    vi.stubEnv("HOME", root);
    const file = path.join(root, ".gemini", "antigravity-cli", "settings.json");
    await invoke({ action: "settings" });
    expect(readFileSync(file, "utf8")).toBe("{}\n");
    writeFileSync(file, '{ "fixture": true }\n');
    await invoke({ action: "settings" });
    expect(readFileSync(file, "utf8")).toBe('{ "fixture": true }\n');
    expect(deps.openPath.mock.calls).toEqual([[file], [file]]);
  });

  it("reports older overrides and skips unsupported native usage", async () => {
    installFixture("1.5.15");
    deps.override.mockReturnValue(executable);
    expect(await invoke({ action: "status", includeAccountQuota: true })).toMatchObject({
      version: "1.5.15", runtimeWarning: expect.stringContaining("1.5.16"),
      usageError: expect.stringContaining("1.5.22"),
    });
    expect(deps.usage).not.toHaveBeenCalled();
  });

  it("rejects a probe started before a credential revision changed", async () => {
    installFixture();
    const catalogStarted = deferred<void>();
    const result = deferred<{ tier: { name: string } }>();
    deps.catalog.mockImplementation(() => {
      catalogStarted.resolve();
      return result.promise;
    });
    const status = invoke({ action: "status" });
    const outcome = expect(status).rejects.toThrow("Antigravity settings changed.");
    await catalogStarted.promise;
    deps.publicStatus.mockReturnValue({ method: "google", keyConfigured: false, revision: "next" });
    result.resolve({ tier: { name: "Previous plan" } });
    await outcome;
  });

  it("forwards a first Google sign-in download until the runtime is ready", async () => {
    const off = vi.fn();
    let report!: (id: string, progress: number) => void;
    deps.listen.mockImplementationOnce(listener => { report = listener; return off; });
    const runtime = deferred<{ executable: string; version: string }>();
    deps.resolve.mockReturnValueOnce(runtime.promise);
    const { spawned, stderr } = fixtureLoginProcess();
    const login = invoke({ action: "login" });
    expect(deps.listen).toHaveBeenCalledOnce();
    report("antigravity", 40);
    expect(deps.emit).toHaveBeenCalledWith("antigravity-install-progress", 40);
    expect(off).not.toHaveBeenCalled();
    runtime.resolve({ executable, version: "1.5.23" });
    await spawned.promise;
    expect(off).toHaveBeenCalledOnce();
    stderr.write("https://accounts.google.com/o/oauth2/v2/auth?state=synthetic-fixture\n");
    await expect(login).resolves.toMatchObject({ attemptId: expect.any(String) });
  });

  it("opens the validated browser URL once in main and sends codes to the same native attempt", async () => {
    installFixture();
    const { stdout, stderr, writes, exit, spawned } = fixtureLoginProcess();
    deps.completeGoogleLogin.mockReturnValue(true);
    const login = invoke({ action: "login" }) as Promise<{ attemptId: string }>;
    await spawned.promise;
    stdout.write("https://accounts.google.com.example.test/o/oauth2/v2/auth?state=ignored\n");
    stderr.write("https://accounts.google.com/o/oauth2/v2/aut");
    expect(deps.openExternal).not.toHaveBeenCalled();
    stderr.write("h?state=synthetic-fixture\n");
    const attempt = await login;
    expect(Object.keys(attempt)).toEqual(["attemptId"]);
    expect(deps.openExternal.mock.calls).toEqual([["https://accounts.google.com/o/oauth2/v2/auth?state=synthetic-fixture"]]);
    expect(deps.spawn.mock.calls[0][0]).toMatchObject({
      command: executable, args: ["acp", "--login"],
    });
    expect(deps.spawn.mock.calls[0][0].env).not.toHaveProperty("GEMINI_API_KEY");
    const accepted = invoke({ action: "submitCode", attemptId: attempt.attemptId, code: "4/fixture-value" });
    expect(writes).toEqual(["4/fixture-value\n"]);
    exit.resolve({ code: 0 });
    await accepted;
    expect(deps.completeGoogleLogin).toHaveBeenCalledWith(revision);
    expect(deps.publish).toHaveBeenCalledOnce();
  });

  it("retires the exact attempt when the user changes authentication mid-verification", async () => {
    installFixture();
    const { stdout, writes, spawned, stop } = fixtureLoginProcess();
    const login = invoke({ action: "login" }) as Promise<{ attemptId: string }>;
    await spawned.promise;
    stdout.write("https://accounts.google.com/o/oauth2/auth?state=fixture\n");
    const { attemptId } = await login;
    await expect(invoke({ action: "submitCode", attemptId: revision, code: "4/fixture" })).rejects.toThrow();
    expect(writes).toHaveLength(0);

    const verification = invoke({ action: "submitCode", attemptId, code: "4/fixture" });
    const failure = expect(verification).rejects.toThrow("Couldn’t complete Google sign-in.");
    expect(writes).toHaveLength(1);
    await invoke({ action: "select", method: "apiKey" });
    await failure;
    expect(stop).toHaveBeenCalledOnce();
    expect(deps.completeGoogleLogin).not.toHaveBeenCalled();
    expect(deps.select).toHaveBeenCalledWith("apiKey");
    expect(deps.publish).toHaveBeenCalledOnce();
  });
});
