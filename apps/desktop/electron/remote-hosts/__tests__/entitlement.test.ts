// Remote workspaces entitlement: the `/v1/me` staff role, held in Electron
// main's memory for one account, session and control-plane API at a time.

import { describe, expect, it } from "vitest";
import { RemoteHostsEntitlements } from "../entitlement";

const A = { account: "account-a", session: "session-1" };

function entitlements(role: string | null, answeredFor = A.account) {
  const state = { lookups: 0, api: "https://control-plane.test", fail: false };
  const store = new RemoteHostsEntitlements({
    lookup: async () => {
      state.lookups += 1;
      if (state.fail) throw new Error("unavailable");
      return { accountId: answeredFor, staffRole: role };
    },
    api: () => state.api,
  });
  return { state, store };
}

describe("remote hosts entitlement", () => {
  it("entitles the developer and platform_owner roles only, and nothing before the read", async () => {
    for (const [role, entitled] of [["developer", true], ["platform_owner", true], ["support_admin", false], [null, false]] as const) {
      const { store } = entitlements(role);
      expect(store.entitled(A)).toBe(false);
      await store.ensure(A);
      expect(store.entitled(A), String(role)).toBe(entitled);
    }
  });

  it("is bound to the account, the session and the API it was read from", async () => {
    const { state, store } = entitlements("developer");
    await store.ensure(A);
    expect(store.entitled(A)).toBe(true);
    expect(store.entitled({ ...A, session: "session-2" })).toBe(false);
    expect(store.entitled({ ...A, account: "account-b" })).toBe(false);
    state.api = "https://other-control-plane.test";
    expect(store.entitled(A)).toBe(false);
    await store.ensure(A);
    expect(state.lookups).toBe(2);
  });

  it("drops a read that an invalidation overtook, or that answered for another account, and fails closed on error", async () => {
    const { state, store } = entitlements("developer");
    const pending = store.ensure(A);
    store.invalidate();
    await pending;
    expect(store.entitled(A)).toBe(false);
    const other = entitlements("developer", "account-b");
    await other.store.ensure(A);
    expect(other.store.entitled(A)).toBe(false);
    state.fail = true;
    await store.ensure(A);
    expect(store.entitled(A)).toBe(false);
    // A failed read is not remembered: the next turn-on asks again.
    state.fail = false;
    await store.ensure(A);
    expect(store.entitled(A)).toBe(true);
  });
});
