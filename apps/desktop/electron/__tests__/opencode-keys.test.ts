import { beforeEach, expect, it, vi } from "vitest";
import { openCodeEnvironment } from "../../src/engine/agents/adapters/opencode/environment";
import { readAcpCredentialSnapshot } from "../acp-provider-credentials";
import { openCodeProviderKeys } from "../ipc/commands/opencode-provider-keys";

const vault = vi.hoisted(() => new Map<string, string | null>());
const push = vi.hoisted(() => vi.fn());
vi.mock("../secret-store", () => ({
  readSecretValues: (ids: string[]) => Object.fromEntries(ids.map(id => [id, vault.get(id) ?? null])),
  updateSecretValues: (ids: string[], mutate: (values: Record<string, string | null>) => Record<string, string | null>) => {
    const values = Object.fromEntries(ids.map(id => [id, vault.get(id) ?? null]));
    for (const [id, value] of Object.entries(mutate(values))) vault.set(id, value);
  },
}));
vi.mock("../sidecar", () => ({ pushProviderCredentialsToEngine: push }));

const invoke = (args: Record<string, unknown>) => openCodeProviderKeys(args, {} as Electron.IpcMainInvokeEvent);
const save = (id: string, value: string | null) => invoke({ action: "save", id, value });
beforeEach(() => {
  vault.clear();
  vi.resetAllMocks();
});

it("projects configured IDs and revisions to Settings and the selected keys to OpenCode", async () => {
  expect(await invoke({ action: "list" })).toEqual({ ids: [], revision: null });
  const first = await save("OPENAI_API_KEY", "fixture-a");
  expect(first).toEqual({ ids: ["OPENAI_API_KEY"], revision: expect.any(String) });
  const second = await save("OPENAI_API_KEY", "fixture-b");
  expect(second).not.toEqual(first);
  expect(second).toEqual(await invoke({ action: "list" }));
  const snapshot = readAcpCredentialSnapshot("opencode");
  expect(openCodeEnvironment({ OPENAI_API_KEY: "ambient" }, snapshot).OPENAI_API_KEY).toBe("fixture-b");
  expect(push).toHaveBeenCalledTimes(2);
});

it("retains sibling credentials and rotates revision after the last removal", async () => {
  await save("OPENAI_API_KEY", "fixture-a");
  await save("COPILOT_GITHUB_TOKEN", "fixture-b");
  expect(await save("OPENAI_API_KEY", null)).toEqual({ ids: ["COPILOT_GITHUB_TOKEN"], revision: expect.any(String) });
  const previous = readAcpCredentialSnapshot("opencode");
  expect(previous?.keys).toEqual({ copilot_github_token: "fixture-b" });
  await save("COPILOT_GITHUB_TOKEN", null);
  const empty = readAcpCredentialSnapshot("opencode");
  expect(empty?.revision).not.toBe(previous?.revision);
  expect(empty?.keys).toEqual({});
});

it("rejects unknown actions, IDs and invalid key values before touching the store", async () => {
  await expect(invoke({ action: "get" })).rejects.toThrow("Unknown");
  await expect(save("NODE_OPTIONS", "fixture")).rejects.toThrow("Unknown");
  await expect(save("OPENAI_API_KEY", "a\nb")).rejects.toThrow("valid");
  expect(vault.size).toBe(0);
  expect(push).not.toHaveBeenCalled();
});
