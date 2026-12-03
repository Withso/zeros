import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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

import { acpCredentialStatus, resetAcpCredential, saveAcpCredentialKey, selectAcpCredentialMethod } from "../acp-provider-credentials";
import { readProviderCredentialsForEngine } from "../provider-credentials";
import { hasSecret, setSecret } from "../secret-store";

const provider = "fixture-provider";
const keyId = "catalog";
const acpAccount = "acp-provider-connections";
let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "zeros-acp-credentials-"));
  vi.stubEnv("ZEROS_SHARED_SECRETS_DIR", directory);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

it("exposes key presence and advances the credential revision when the last key is removed", () => {
  expect(acpCredentialStatus(provider)).toBeNull();
  const value = "catalog fixture value";
  saveAcpCredentialKey(provider, keyId, value);
  const status = acpCredentialStatus(provider)!;
  expect(status).toEqual({ method: "cli", revision: expect.any(String), configured: [keyId] });
  const privateSnapshot = readProviderCredentialsForEngine().acp?.[provider];
  expect(privateSnapshot).toMatchObject({ revision: status.revision, keys: { [keyId]: value } });

  saveAcpCredentialKey(provider, keyId, null);
  const removed = acpCredentialStatus(provider)!;
  expect(removed).toEqual({ method: "cli", revision: expect.any(String), configured: [] });
  expect(removed.revision).not.toBe(status.revision);
  expect(readProviderCredentialsForEngine().acp?.[provider]).toEqual({ method: "cli", revision: removed.revision, keys: {} });
});

it("preserves the current method and rotated key when an older account selection finishes", async () => {
  saveAcpCredentialKey(provider, keyId, "initial fixture value");
  const before = acpCredentialStatus(provider)!;
  expect(await selectAcpCredentialMethod(provider, "apiKey", "current-account", before.revision)).toBe(true);
  const selected = acpCredentialStatus(provider)!;
  expect(selected.revision).not.toBe(before.revision);

  const rotatedKey = "rotated fixture value";
  saveAcpCredentialKey(provider, keyId, rotatedKey);
  const rotated = acpCredentialStatus(provider)!;
  expect(rotated.revision).not.toBe(selected.revision);
  expect(await selectAcpCredentialMethod(provider, "cli", "stale-account", selected.revision)).toBe(false);
  expect(acpCredentialStatus(provider)).toEqual(rotated);
  expect(readProviderCredentialsForEngine().acp?.[provider]).toMatchObject({
    method: "apiKey", accountId: "current-account", revision: rotated.revision, keys: { [keyId]: rotatedKey },
  });
});

it("preserves legacy key-decryption behavior alongside healthy ACP credentials", () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    setSecret("anthropic-api-key", "unreadable fixture");
    setSecret("openai-api-key", "legacy fixture value");
    saveAcpCredentialKey(provider, keyId, "catalog fixture value");
    const packet = readProviderCredentialsForEngine();
    expect(packet.claude).toBeNull();
    expect(hasSecret("anthropic-api-key")).toBe(true);
    expect(packet.codex).toEqual({ apiKey: "legacy fixture value" });
    expect(packet.acp?.[provider]?.keys).toEqual({ [keyId]: "catalog fixture value" });
    expect(packet.acpUnavailable).toBeUndefined();
  } finally {
    warn.mockRestore();
  }
});

it.each([
  ["unreadable", "unreadable fixture"],
  ["malformed", "{"],
])("keeps legacy provider keys available when the ACP credential record is %s", (_, value) => {
  const legacy = "legacy fixture value";
  setSecret("anthropic-api-key", legacy);
  setSecret(acpAccount, value);
  const packet = readProviderCredentialsForEngine();
  expect(packet.claude).toEqual({ apiKey: legacy });
  expect(packet.acpUnavailable).toBe(true);
  expect(packet.acp).toBeUndefined();
});

it.each([
  ["unreadable", "unreadable fixture"],
  ["malformed", "{"],
])("isolates a %s ACP provider slot from its sibling and legacy providers", (_, value) => {
  const broken = "fixture-unavailable";
  const legacy = "legacy fixture value";
  const siblingKey = "sibling fixture value";
  setSecret("anthropic-api-key", legacy);
  saveAcpCredentialKey(provider, keyId, siblingKey);
  setSecret(`${acpAccount}:${broken}`, value);
  expect(() => acpCredentialStatus(broken)).toThrow(/re-enter.*saved connection/i);
  expect(acpCredentialStatus(provider)?.configured).toEqual([keyId]);
  const packet = readProviderCredentialsForEngine();
  expect(packet.claude).toEqual({ apiKey: legacy });
  expect(packet.acp?.[provider]?.keys).toEqual({ [keyId]: siblingKey });
  expect(packet.acp?.[broken]).toBeUndefined();
  expect(packet.acpUnavailable).toEqual([broken]);
});

it("retains usable prototype accounts when another aggregate entry is malformed", () => {
  const revision = "00000000-0000-4000-8000-000000000001";
  const valid = { method: "apiKey", revision, keys: { catalog: "prototype fixture value" } };
  setSecret(acpAccount, JSON.stringify({ [provider]: valid, "fixture-unavailable": null }));
  const packet = readProviderCredentialsForEngine();
  expect(packet.acp).toEqual({ [provider]: valid });
  expect(packet.acpUnavailable).toEqual(["fixture-unavailable"]);

  saveAcpCredentialKey(provider, keyId, null);
  const migrated = readProviderCredentialsForEngine();
  expect(migrated.acp?.[provider]).toEqual({ method: "apiKey", revision: expect.any(String), keys: {} });
  expect(migrated.acp?.[provider]?.revision).not.toBe(revision);
  expect(migrated.acpUnavailable).toEqual(["fixture-unavailable"]);
});

it("repairs only a still-unreadable provider and leaves a newer sign-in intact", async () => {
  expect(resetAcpCredential(provider)).toBe(false);
  const other = "fixture-alternate";
  saveAcpCredentialKey(other, keyId, "sibling fixture");
  setSecret(acpAccount, "{}");
  setSecret(acpAccount + ":" + provider, "unreadable fixture");
  const path = join(directory, "secrets.json");
  const before = JSON.parse(await readFile(path, "utf8"));
  expect(resetAcpCredential(provider)).toBe(true);
  saveAcpCredentialKey(provider, keyId, "new sign-in fixture");
  const repaired = await readFile(path, "utf8");
  expect(resetAcpCredential(provider)).toBe(false);
  expect(await readFile(path, "utf8")).toBe(repaired);
  const after = JSON.parse(repaired);
  expect(after[acpAccount]).toBe(before[acpAccount]);
  expect(after[acpAccount + ":" + other]).toBe(before[acpAccount + ":" + other]);
});

it("quarantines malformed ACP ciphertext envelopes without overwriting a healthy legacy account", async () => {
  const path = join(directory, "secrets.json");
  setSecret("anthropic-api-key", "legacy fixture");
  const before = JSON.parse(await readFile(path, "utf8"));
  const name = acpAccount + ":" + provider;
  await writeFile(path, JSON.stringify({ ...before, [name]: { damaged: true } }));
  const packet = readProviderCredentialsForEngine();
  expect(packet.acpUnavailable).toEqual([provider]);
  expect(packet.claude?.apiKey).toBe("legacy fixture");
  expect(resetAcpCredential(provider)).toBe(true);
  expect(JSON.parse(await readFile(path, "utf8"))["anthropic-api-key"]).toBe(before["anthropic-api-key"]);
});
