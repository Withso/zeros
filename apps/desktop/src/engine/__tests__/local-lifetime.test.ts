import { expect, it, vi } from "vitest";
import type { ZerosEngine } from "../zeros-engine";
import { OAuthVault } from "../agents/gateway/oauth-provider";
import { McpVaultConfirmation } from "../agents/gateway/vault-confirmation";
import { prepareSidecarStop } from "../local-lifetime";

it("keeps admission open for new work during checkpoint and retires it synchronously before teardown", async () => {
  let idle = true;
  const retire = vi.fn();
  const engine = {
    isProfileIdle: () => idle, workingChatCount: () => 0, localQueues: new Map(),
    pendingQuestionRequests: new Map(), pendingPermissionRequests: new Map(),
    mcpVault: null, mcpVaultSeeded: Promise.resolve(),
    checkpointProfile: async () => { await Promise.resolve(); idle = false; },
    local: { replaceDesktopAuthority: retire },
  };
  const reply = vi.fn();
  const stop = vi.fn(() => expect(retire).toHaveBeenCalledOnce());
  const drain = () => prepareSidecarStop(engine as unknown as ZerosEngine, reply, stop, async () => false);
  await expect(drain()).rejects.toThrow();
  expect(reply).toHaveBeenCalledWith('{"type":"engine.lifetimeBusy"}\n');
  expect(retire).not.toHaveBeenCalled();
  expect(stop).not.toHaveBeenCalled();
  idle = true;
  engine.checkpointProfile = async () => {};
  engine.pendingQuestionRequests.set("pending", {});
  await expect(drain()).rejects.toThrow();
  expect(retire).not.toHaveBeenCalled();
  engine.pendingQuestionRequests.clear();
  await drain();
  expect(stop).toHaveBeenCalledOnce();
});

it("admits only an explicit Darwin Local source launch, even with injected flags", async () => {
  const { lifetimeRequested } = await import("../local-lifetime");
  const original = process.platform;
  try {
    vi.stubEnv("ZEROS_DEV", "1");
    vi.stubEnv("ZEROS_CHANNEL", "dev");
    vi.stubEnv("ZEROS_LOCAL_DEVELOPMENT", "1");
    process.argv.push("--local-lifetime");
    Object.defineProperty(process, "platform", { value: "linux" });
    expect(lifetimeRequested()).toBe(false);
    Object.defineProperty(process, "platform", { value: "darwin" });
    expect(lifetimeRequested()).toBe(true);
    for (const installed of [true, false]) {
      vi.stubGlobal("__ZEROS_INSTALLED_DEV_PROFILE__", installed);
      expect(lifetimeRequested()).toBe(false);
    }
  } finally {
    process.argv.pop();
    Object.defineProperty(process, "platform", { value: original });
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});

it.each(["refused", "changed", "unseeded", "saved"])("requires exact durable sidecar vault confirmation (%s)", async scenario => {
  const vault = new OAuthVault();
  if (scenario !== "unseeded") vault.replaceEntry("fixture", {});
  let writes = 0;
  const confirmation = new McpVaultConfirmation(line => {
    writes++;
    if (scenario === "changed") vault.replaceEntry("another", {});
    queueMicrotask(() => confirmation.accept({
      type: "host.mcpVaultPersisted", requestId: JSON.parse(line).requestId, ok: scenario !== "refused",
    }));
  });
  const retire = vi.fn(), stop = vi.fn(), reschedule = vi.fn();
  const engine = {
    isProfileIdle: () => true, workingChatCount: () => 0, localQueues: new Map(),
    pendingQuestionRequests: new Map(), pendingPermissionRequests: new Map(),
    mcpVaultSeeded: scenario === "unseeded" ? new Promise(() => {}) : Promise.resolve(),
    vaultPersistTimer: scenario === "refused" ? setTimeout(() => {}, 5000) : null,
    scheduleVaultPersist: reschedule,
    mcpVault: vault, vaultConfirmation: confirmation, vaultTransactionCount: 0,
    checkpointProfile: async () => {}, local: { replaceDesktopAuthority: retire },
  };
  const drain = prepareSidecarStop(engine as unknown as ZerosEngine, () => {}, stop, async () => false);
  if (scenario === "saved") await drain;
  else await expect(drain).rejects.toThrow();
  if (scenario === "refused") expect(reschedule).toHaveBeenCalledOnce();
  expect(writes).toBe(scenario === "unseeded" ? 0 : 1);
  expect(stop).toHaveBeenCalledTimes(scenario === "saved" ? 1 : 0);
  expect(retire).toHaveBeenCalledTimes(scenario === "saved" ? 1 : 0);
});
