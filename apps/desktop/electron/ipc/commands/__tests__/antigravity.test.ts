import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
  completeGoogleLogin: vi.fn(),
  publish: vi.fn(),
  override: vi.fn(),
  location: vi.fn(),
  resolve: vi.fn(),
  catalog: vi.fn(),
  usage: vi.fn(),
  spawn: vi.fn(),
  openExternal: vi.fn(),
  reveal: vi.fn(),
  openPath: vi.fn(),
}));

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
  completeAntigravityGoogleLogin: deps.completeGoogleLogin,
}));
vi.mock("../../../sidecar", () => ({ pushProviderCredentialsToEngine: deps.publish }));
vi.mock("../../../../src/engine/settings/device-provider-path", () => ({ deviceProviderExecutable: deps.override }));
vi.mock("../../../../src/engine/agents/adapters/acp/runtime", () => ({
  acpRuntimeLocation: deps.location,
  resolveAcpRuntime: deps.resolve,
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

import { antigravitySettings } from "../antigravity";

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

beforeEach(() => {
  vi.resetAllMocks();
  root = mkdtempSync(path.join(tmpdir(), "zeros-antigravity-ipc-"));
  executable = path.join(root, "agy");
  deps.location.mockReturnValue({ executable });
  deps.publicStatus.mockReturnValue({ method: "cli", keyConfigured: false, revision });
  deps.credentials.mockReturnValue({ method: "cli", revision, keys: {} });
  deps.catalog.mockResolvedValue({ tier: { name: "Google AI Pro", upgradeUri: "https://antigravity.google/g1-upgrade" } });
  deps.usage.mockResolvedValue([{ label: "Gemini 4 · Standard", usedPercent: 25 }]);
});

afterEach(() => {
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
      { action: "select", method: "unknown" },
      { action: "submitCode", attemptId: revision, code: "https://example.test/code" },
    ]) {
      await expect(invoke(input)).rejects.toThrow("Invalid Antigravity settings request.");
    }
    expect(deps.resolve).not.toHaveBeenCalled();
    expect(deps.save).not.toHaveBeenCalled();
    expect(deps.spawn).not.toHaveBeenCalled();
  });

  it("offers the managed install without downloading from status or Finder", async () => {
    expect(await invoke({ action: "status" })).toMatchObject({
      version: null, installAvailable: true,
    });
    await expect(invoke({ action: "reveal" })).rejects.toThrow();
    expect(deps.resolve).not.toHaveBeenCalled();
    deps.resolve.mockResolvedValue({ executable, version: "1.5.23" });
    await invoke({ action: "install" });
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
    deps.credentials.mockReturnValue({ method: "apiKey", revision, keys: { "gemini-api-key": key } });
    const snapshot = await invoke({ action: "status", includeAccountQuota: true });
    expect(snapshot).toMatchObject({ method: "apiKey", keyConfigured: true });
    expect(snapshot).not.toHaveProperty("plan");
    expect(snapshot).not.toHaveProperty("upgrade");
    expect(deps.catalog.mock.calls[0][0].env.GEMINI_API_KEY).toBe(key);
    expect(deps.usage).not.toHaveBeenCalled();
    expect(JSON.stringify(snapshot)).not.toContain(key);
  });

  it("saves or removes a key without selecting a different sign-in method", async () => {
    await invoke({ action: "saveKey", key: " temporary-fixture " });
    await invoke({ action: "saveKey", key: null });
    expect(deps.save.mock.calls).toEqual([["temporary-fixture"], [null]]);
    expect(deps.select).not.toHaveBeenCalled();
    expect(deps.publish).toHaveBeenCalledTimes(2);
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
    const catalogStarted = Promise.withResolvers<void>();
    const result = Promise.withResolvers<{ tier: { name: string } }>();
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

  it("opens the validated browser URL once in main and sends codes to the same native attempt", async () => {
    installFixture();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const stdin = new PassThrough();
    const chunks: string[] = [];
    stdin.on("data", (part: Buffer) => chunks.push(part.toString()));
    const exit = Promise.withResolvers<{ code: number }>();
    const spawned = Promise.withResolvers<void>();
    deps.spawn.mockImplementation(() => {
      spawned.resolve();
      return { child: { stdout, stderr, stdin }, exited: exit.promise, stop: vi.fn(async () => {}) };
    });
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
    expect(chunks).toEqual(["4/fixture-value\n"]);
    exit.resolve({ code: 0 });
    await accepted;
    expect(deps.completeGoogleLogin).toHaveBeenCalledWith(revision);
    expect(deps.publish).toHaveBeenCalledOnce();
  });
});
