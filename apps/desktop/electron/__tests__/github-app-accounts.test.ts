import { describe, expect, it } from "vitest";

import { describeGithubAppSlots, GITHUB_APP_PARKED_ACCOUNT, selectGithubAppConnection } from "../github-app-accounts";
import { GITHUB_APP_ACCOUNT } from "../github-credential-store";

function connection(owner: string | undefined, token: string) {
  return JSON.stringify({
    method: "github-app",
    accessToken: token,
    refreshToken: `refresh-${token}`,
    gitHost: "github.com",
    gitHttpUsername: "x-access-token",
    expiresAtMs: Date.now() + 3_600_000,
    ...(owner ? { ownerSub: owner } : {}),
  });
}

function memoryStore(initial: Record<string, string>) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    update(accounts: readonly string[], update: (current: Record<string, string | null>) => Record<string, string | null>) {
      const next = update(Object.fromEntries(accounts.map((account) => [account, values.get(account) ?? null])));
      for (const account of accounts) {
        const value = next[account] ?? null;
        if (value === null) values.delete(account);
        else values.set(account, value);
      }
    },
    inUse: () => {
      const raw = values.get(GITHUB_APP_ACCOUNT);
      return raw ? (JSON.parse(raw) as { accessToken: string }).accessToken : null;
    },
  };
}

describe("per-account GitHub App connections", () => {
  it("parks the previous account's connection and brings each one back on switch", () => {
    const store = memoryStore({ [GITHUB_APP_ACCOUNT]: connection("account-a", "token-a") });
    expect(selectGithubAppConnection(store, "account-b")).toBe(true);
    expect(store.inUse()).toBeNull();

    // Account B connects GitHub; A's connection is still parked.
    store.values.set(GITHUB_APP_ACCOUNT, connection("account-b", "token-b"));
    expect(selectGithubAppConnection(store, "account-a")).toBe(true);
    expect(store.inUse()).toBe("token-a");
    expect(selectGithubAppConnection(store, "account-b")).toBe(true);
    expect(store.inUse()).toBe("token-b");
    expect(selectGithubAppConnection(store, "account-b")).toBe(false);
    expect(store.values.get(GITHUB_APP_PARKED_ACCOUNT)).toContain("token-a");
  });

  it("leaves a connection without a recorded owner, and does nothing when signed out", () => {
    const store = memoryStore({ [GITHUB_APP_ACCOUNT]: connection(undefined, "legacy") });
    expect(selectGithubAppConnection(store, "account-b")).toBe(false);
    expect(store.inUse()).toBe("legacy");
    expect(selectGithubAppConnection(memoryStore({ [GITHUB_APP_ACCOUNT]: connection("account-a", "token-a") }), null)).toBe(false);
  });
});

describe("account-connection caches", () => {
  const cache = (owner: string, token: string) => JSON.stringify({
    ...JSON.parse(connection(owner, token)), refreshToken: undefined, source: "account", connectionId: "conn-1",
  });

  it("drops another account's cache instead of parking it, and still restores a parked legacy pair", () => {
    const parkedB = JSON.stringify({ version: 1, connections: [JSON.parse(connection("account-b", "token-b"))] });
    const store = memoryStore({ [GITHUB_APP_ACCOUNT]: cache("account-a", "cache-a"), [GITHUB_APP_PARKED_ACCOUNT]: parkedB });
    expect(selectGithubAppConnection(store, "account-b")).toBe(true);
    expect(store.inUse()).toBe("token-b");
    expect(store.values.has(GITHUB_APP_PARKED_ACCOUNT)).toBe(false);

    const alone = memoryStore({ [GITHUB_APP_ACCOUNT]: cache("account-a", "cache-a") });
    expect(selectGithubAppConnection(alone, "account-b")).toBe(true);
    expect(alone.inUse()).toBeNull();
    expect(alone.values.has(GITHUB_APP_PARKED_ACCOUNT)).toBe(false);
    expect(selectGithubAppConnection(alone, "account-a")).toBe(false);
    expect(alone.inUse()).toBeNull();
  });

  it("drops the cache on sign-out but keeps a legacy pair", () => {
    const signedOut = memoryStore({ [GITHUB_APP_ACCOUNT]: cache("account-a", "cache-a") });
    expect(selectGithubAppConnection(signedOut, null)).toBe(true);
    expect(signedOut.inUse()).toBeNull();
    const legacy = memoryStore({ [GITHUB_APP_ACCOUNT]: connection("account-a", "token-a") });
    expect(selectGithubAppConnection(legacy, null)).toBe(false);
    expect(legacy.inUse()).toBe("token-a");
  });

  it("keeps this account's cache in place", () => {
    const store = memoryStore({ [GITHUB_APP_ACCOUNT]: cache("account-a", "cache-a") });
    expect(selectGithubAppConnection(store, "account-a")).toBe(false);
    expect(store.inUse()).toBe("cache-a");
  });
});

// B9: the launch line that says which state the Local GitHub App connection is in, without a token or an ID.
describe("describing this Mac's GitHub App slots", () => {
  const parked = (...owners: string[]) => JSON.stringify({ version: 1, connections: owners.map(owner => JSON.parse(connection(owner, `t-${owner}`))) });
  it.each([
    [{}, "account-a", "app=absent parked=0 parked_this_account=no"],
    [{ [GITHUB_APP_ACCOUNT]: connection("account-a", "x") }, "account-a", "app=this_account parked=0 parked_this_account=no"],
    [{ [GITHUB_APP_ACCOUNT]: connection("account-b", "x"), [GITHUB_APP_PARKED_ACCOUNT]: parked("account-a") }, "account-a", "app=other_account parked=1 parked_this_account=yes"],
    [{ [GITHUB_APP_ACCOUNT]: connection(undefined, "x") }, "account-a", "app=no_owner parked=0 parked_this_account=no"],
    [{ [GITHUB_APP_ACCOUNT]: "{not json" }, null, "app=unreadable parked=0 parked_this_account=no"],
  ])("%#", (values, owner, line) => {
    const described = describeGithubAppSlots(values, owner);
    expect(described).toBe(line);
    expect(described).not.toMatch(/account-|t-|refresh|x-access/);
  });
});
