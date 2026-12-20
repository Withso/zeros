import { afterEach, describe, expect, it } from "vitest";
import {
  acpCredentialSnapshot,
  acpCredentialUnavailable,
  clearDesktopCredentials,
  providerAccountProfile,
  providerAuthenticationMethod,
  providerCredential,
  seedProviderCredentials,
} from "../provider-credentials";
const empty = {
  claude: null,
  codex: null,
  cursor: null,
  cursorSubscription: null,
};
afterEach(() => seedProviderCredentials(empty));
describe("private provider credential projection", () => {
  it("retains selection without keys or a connected profile until a valid desktop seed", () => {
    const id = "00000000-0000-4000-8000-000000000001";
    const selection = {
      ...empty,
      claude: { apiKey: "fixture" }, cursorSubscription: { apiKey: "subscription" },
      authMethods: { claude: "apiKey", codex: "account", cursor: "account" },
      accountProfiles: { claude: null, codex: { id, revision: 2, state: "connected", configDir: "/selected" }, cursor: null },
      acp: { example: { method: "manual", revision: id, keys: { key: "fixture" } } },
      acpUnavailable: ["other"],
    };
    expect(seedProviderCredentials(selection)).toBe(true);
    clearDesktopCredentials();
    clearDesktopCredentials();
    expect(seedProviderCredentials({})).toBe(false);
    expect(providerCredential("claude", "api-key")).toBeNull();
    expect(providerCredential("cursor", "subscription")).toBeNull();
    expect(providerAuthenticationMethod("claude")).toBe("apiKey");
    expect(providerAccountProfile("codex")).toMatchObject({ id, revision: 2, state: "disconnected" });
    expect(acpCredentialSnapshot("example")).toBeNull();
    expect(acpCredentialUnavailable("example")).toBe(true);
    expect(acpCredentialUnavailable("other")).toBe(true);
    expect(acpCredentialUnavailable("unrelated")).toBe(false);
    expect(seedProviderCredentials(selection)).toBe(true);
    expect(providerAccountProfile("codex")?.state).toBe("connected");
    expect(acpCredentialUnavailable("example")).toBe(false);
  });

  it("selects subscription and pasted keys independently and fails closed on expiry", () => {
    seedProviderCredentials({
      ...empty,
      cursor: { apiKey: "manual" },
      cursorSubscription: { apiKey: "subscription", expiresAtMs: 2_000 },
    });
    expect(providerCredential("cursor", "subscription", 1_000)?.apiKey).toBe(
      "subscription",
    );
    expect(providerCredential("cursor", "api-key", 1_000)?.apiKey).toBe(
      "manual",
    );
    expect(providerCredential("cursor", "subscription", 2_000)).toBeNull();
    seedProviderCredentials(empty);
    expect(providerCredential("cursor", "api-key")).toBeNull();
  });
  it("validates the private message and only adopts Claude/Codex API keys in API-key mode", () => {
    expect(seedProviderCredentials({ bad: "payload" })).toBe(false);
    expect(
      seedProviderCredentials({ ...empty, codex: { apiKey: "test-key" } }),
    ).toBe(true);
    expect(providerCredential("codex", "cli")).toBeNull();
    expect(providerCredential("codex", "api-key")?.apiKey).toBe("test-key");
  });
});
