import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  app: { getPath: () => "/unused-electron-user-data" },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (value: string) => Buffer.from(value, "utf8"),
    decryptString: (value: Buffer) => {
      const decoded = value.toString("utf8");
      if (decoded === "unreadable fixture") throw new Error("Test decryption failure");
      return decoded;
    },
  },
}));
const push = vi.hoisted(() => vi.fn());
vi.mock("../sidecar", () => ({ pushProviderCredentialsToEngine: push }));

import { openCodeEnvironment } from "../../src/engine/agents/adapters/opencode/environment";
import { readAcpCredentialSnapshot } from "../acp-provider-credentials";
import { openCodeProviderKeys } from "../ipc/commands/opencode-provider-keys";
import { setSecret } from "../secret-store";

const account = "acp-provider-connections:opencode";
let directory: string;
const invoke = (args: Record<string, unknown>) => openCodeProviderKeys(args, {} as Electron.IpcMainInvokeEvent);
const save = (id: string, value: string | null) => invoke({ action: "save", id, value });
const secrets = async () => JSON.parse(await readFile(join(directory, "secrets.json"), "utf8")) as Record<string, string>;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "zeros-opencode-keys-"));
  vi.stubEnv("ZEROS_SHARED_SECRETS_DIR", directory);
  push.mockReset();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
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
  expect(await invoke({ action: "list" })).toEqual({ ids: [], revision: null });
  expect(push).not.toHaveBeenCalled();
});

it.each([
  ["unreadable", "unreadable fixture"],
  ["malformed", "{"],
])("reports a %s OpenCode record and repairs only that record on explicit reset", async (_, value) => {
  setSecret("acp-provider-connections:fixture-sibling", JSON.stringify({ method: "cli", revision: "sibling", keys: {} }));
  setSecret(account, value);
  const before = await secrets();
  expect(await invoke({ action: "list" })).toEqual({ ids: [], revision: null, unreadable: true });
  await expect(save("OPENAI_API_KEY", "fixture")).rejects.toThrow();
  expect(await secrets()).toEqual(before);

  const repaired = await invoke({ action: "reset" });
  expect(repaired).toEqual({ ids: [], revision: expect.any(String) });
  expect(push).toHaveBeenCalledTimes(1);
  const after = await secrets();
  expect(after["acp-provider-connections:fixture-sibling"]).toBe(before["acp-provider-connections:fixture-sibling"]);
  expect(readAcpCredentialSnapshot("opencode")).toEqual({ method: "cli", revision: (repaired as { revision: string }).revision, keys: {} });
  expect(await save("OPENAI_API_KEY", "fixture-after-reset")).toEqual({ ids: ["OPENAI_API_KEY"], revision: expect.any(String) });
});

it("leaves a healthy record saved by another window untouched when a stale reset arrives", async () => {
  setSecret(account, "unreadable fixture");
  expect(await invoke({ action: "list" })).toMatchObject({ unreadable: true });
  // Another window repairs the record and saves a key before this reset lands.
  await invoke({ action: "reset" });
  const saved = await save("OPENAI_API_KEY", "fixture-concurrent");
  const stored = await secrets();
  push.mockClear();

  expect(await invoke({ action: "reset" })).toEqual(saved);
  expect(await secrets()).toEqual(stored);
  expect(push).not.toHaveBeenCalled();
  expect(readAcpCredentialSnapshot("opencode")?.keys).toEqual({ openai_api_key: "fixture-concurrent" });
});
