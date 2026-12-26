// Who may use other computers, as `/v1/me` says it, held in Electron main's
// memory for one account, session and control-plane API at a time.

import { describe, expect, it } from "vitest";
import { RemoteHostsEntitlements } from "../entitlement";

const A = { account: "account-a", session: "session-1" };

function entitlements(may: boolean, answeredFor = A.account) {
  const state = { may, lookups: 0, api: "https://control-plane.test", fail: false };
  const store = new RemoteHostsEntitlements({
    lookup: async () => {
      state.lookups += 1;
      if (state.fail) throw new Error("unavailable");
      return { accountId: answeredFor, remoteMachines: state.may };
    },
    api: () => state.api,
  });
  return { state, store };
}

describe("remote hosts entitlement", () => {
  it("follows Zeros' answer, and entitles nobody before it", async () => {
    for (const may of [true, false]) {
      const { store } = entitlements(may);
      expect([store.entitled(A), store.decided(A)]).toEqual([false, false]);
      await store.ensure(A);
      expect([store.entitled(A), store.decided(A)]).toEqual([may, true]);
    }
  });

  it("keeps the answer for the session, and after a no asks again only for whoever turns them on", async () => {
    const { state, store } = entitlements(false);
    await store.ensure(A);
    state.may = true;
    await store.ensure(A);
    expect([store.entitled(A), state.lookups]).toEqual([false, 1]);
    state.fail = true;
    await store.ensure(A, true);
    expect([store.entitled(A), store.decided(A)]).toEqual([false, true]);
    state.fail = false;
    await store.ensure(A, true);
    await store.ensure(A, true);
    expect([store.entitled(A), state.lookups]).toEqual([true, 3]);
  });

  it("is bound to the account, the session and the API it was read from", async () => {
    const { state, store } = entitlements(true);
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
    const { state, store } = entitlements(true);
    const pending = store.ensure(A);
    store.invalidate();
    await pending;
    expect(store.entitled(A)).toBe(false);
    const other = entitlements(true, "account-b");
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
