import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Me } from "../../team/control-plane";

type Store = typeof import("../internal-features");

// Create the store before the hoisted mock factory reads it.
const teamStore = vi.hoisted(() => ({ me: null as unknown, status: "ready" }));

vi.mock("../../team/team-store", () => {
  const snapshot = () => ({
    me: teamStore.me,
    status: teamStore.status,
    error: null,
  });
  return {
    getTeamStoreState: snapshot,
    useTeams: () => ({ ...snapshot(), reload: async () => teamStore.me }),
  };
});

function signedInAs(
  staffRole: "platform_owner" | "developer" | "support_admin" | null,
): void {
  teamStore.me = {
    user: {
      id: "00000000-0000-0000-0000-000000000001",
      email: "someone@example.test",
      displayName: null,
      staffRole,
    },
    teams: [],
  } satisfies Me;
}

// Signed out, control plane unconfigured, and first fetch in flight all use a null snapshot.
function signedOut(): void {
  teamStore.me = null;
}

function installLocalStorageStub(): Map<string, string> {
  const backing = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => backing.get(k) ?? null,
    setItem: (k: string, v: string) => void backing.set(k, String(v)),
    removeItem: (k: string) => void backing.delete(k),
  });
  return backing;
}

async function freshStore(): Promise<Store> {
  vi.resetModules();
  return import("../internal-features");
}

beforeEach(() => {
  vi.unstubAllGlobals();
  teamStore.status = "ready";
  signedOut();
});

describe("isInternalUser — the staff gate", () => {
  it.each(["cloudComputerV2", "releaseCandidates"])("ignores retired %s and keeps the other preferences", async retired => {
    signedInAs("developer");
    const backing = installLocalStorageStub();
    const saved = { [retired]: true, bots: false };
    backing.set("zeros.internalFeatures", JSON.stringify(saved));
    const store = await freshStore();
    expect(store.isInternalFeatureEnabled(retired as never)).toBe(false);
    expect(store.isInternalFeatureActive(retired as never)).toBe(false);
    expect(store.isInternalFeatureActive("bots")).toBe(false);
    store.setInternalFeatureEnabled("bots", true);
    expect(JSON.parse(backing.get("zeros.internalFeatures")!)).toEqual({ ...saved, bots: true });
  });

  it("never trusts local development, a stale role or an old rollout switch", async () => {
    const backing = installLocalStorageStub();
    backing.set("zeros.internalFeatures", JSON.stringify({ drive: true, copyLogs: true, bots: true }));
    vi.stubGlobal("window", { __ZEROS_NATIVE__: { localDevelopment: true }, addEventListener: vi.fn() });
    const store = await freshStore();
    expect(store.isInternalUser()).toBe(false);
    signedInAs("developer");
    expect(store.isInternalFeatureActive("bots")).toBe(true);
    for (const stale of ["drive", "copyLogs", "cloudComputerV2", "remoteWorkspaces", "computerUse"])
      expect(store.isInternalFeatureEnabled(stale as never)).toBe(false);
    teamStore.status = "loading";
    expect(store.isInternalFeatureActive("bots")).toBe(true);
    signedOut();
    for (const status of ["idle", "loading", "error"]) {
      teamStore.status = status;
      expect(store.isInternalFeatureActive("bots")).toBe(false);
    }
  });

  it("shows Bots to staff until they turn them off, and never to others", async () => {
    const backing = installLocalStorageStub();
    const store = await freshStore();
    signedInAs("developer");
    expect(store.isInternalFeatureActive("bots")).toBe(true);
    store.setInternalFeatureEnabled("bots", false);
    expect(store.isInternalFeatureActive("bots")).toBe(false);
    expect(JSON.parse(backing.get("zeros.internalFeatures")!)).toEqual({ bots: false });
    store.setInternalFeatureEnabled("bots", true);
    for (const role of [null, "support_admin"] as const) {
      signedInAs(role);
      expect(store.isInternalFeatureActive("bots")).toBe(false);
    }
  });

  it("keeps the new agent chat off for everybody until staff turn it on", async () => {
    const backing = installLocalStorageStub();
    signedInAs("developer");
    let store = await freshStore();
    expect(store.isInternalFeatureActive("agentChat")).toBe(false);
    backing.set("zeros.internalFeatures", JSON.stringify({ bots: false }));
    store = await freshStore();
    expect(store.isInternalFeatureActive("agentChat")).toBe(false);

    store.setInternalFeatureEnabled("agentChat", true);
    expect(store.isInternalFeatureActive("agentChat")).toBe(true);
    expect(store.isInternalFeatureActive("bots")).toBe(false);
    expect(JSON.parse(backing.get("zeros.internalFeatures")!)).toEqual({ bots: false, agentChat: true });
    store = await freshStore();
    expect(store.isInternalFeatureActive("agentChat")).toBe(true);
    for (const role of [null, "support_admin"] as const) {
      signedInAs(role);
      expect(store.isInternalFeatureActive("agentChat")).toBe(false);
    }

    signedInAs("developer");
    for (const broken of ["not-json{{", JSON.stringify({ agentChat: "true" })]) {
      backing.set("zeros.internalFeatures", broken);
      store = await freshStore();
      expect(store.isInternalFeatureActive("agentChat")).toBe(false);
    }
  });

  it("keeps Automations off for everybody until staff turn them on", async () => {
    const backing = installLocalStorageStub();
    signedInAs("developer");
    const store = await freshStore();
    expect(store.isInternalFeatureActive("automations")).toBe(false);
    store.setInternalFeatureEnabled("automations", true);
    expect(store.isInternalFeatureActive("automations")).toBe(true);
    expect(JSON.parse(backing.get("zeros.internalFeatures")!)).toEqual({ automations: true });
    signedInAs(null);
    expect(store.isInternalFeatureActive("automations")).toBe(false);
  });

  it("is true for owners and developers, not a legacy support capability", async () => {
    const store = await freshStore();

    signedInAs("developer");
    expect(store.isInternalUser()).toBe(true);

    signedInAs("platform_owner");
    expect(store.isInternalUser()).toBe(true);

    signedInAs("support_admin");
    expect(store.isInternalUser()).toBe(false);

    signedInAs(null);
    expect(store.isInternalUser()).toBe(false);
  });

  it("fails closed for every unresolved state", async () => {
    const store = await freshStore();
    // Unknown identity must fail closed.
    signedOut();
    expect(store.isInternalUser()).toBe(false);
  });

  it("re-reads the role on every call rather than caching it", async () => {
    const store = await freshStore();
    signedInAs("developer");
    expect(store.isInternalUser()).toBe(true);
    // Sign-out must invalidate staff access before a new account can use this window.
    signedOut();
    expect(store.isInternalUser()).toBe(false);
  });
});

describe("internal feature flags", () => {
  it("rehydrates a persisted flag and ignores corrupt payloads", async () => {
    const backing = installLocalStorageStub();
    backing.set("zeros.internalFeatures", JSON.stringify({ bots: false }));
    let store = await freshStore();
    expect(store.isInternalFeatureEnabled("bots")).toBe(false);

    backing.set("zeros.internalFeatures", "not-json{{");
    store = await freshStore();
    expect(store.isInternalFeatureEnabled("bots")).toBe(true);
  });

  it("reads a record with an unreadable flag as the sync does, and saves the next choice", async () => {
    const backing = installLocalStorageStub();
    backing.set("zeros.internalFeatures", JSON.stringify({ bots: "bad", agentChat: true, later: true }));
    const store = await freshStore();
    const preferences = await import("../../../platform/personal-preferences");
    const shown = () => [store.isInternalFeatureEnabled("bots"), store.isInternalFeatureEnabled("agentChat")];
    expect(shown()).toEqual([true, false]);
    // What the store answers for the same record changes nothing.
    preferences.acceptPersonalPreferences({ internal: { bots: "bad", agentChat: true } }, new Map());
    expect(shown()).toEqual([true, false]);

    backing.set("zeros.internalFeatures", JSON.stringify({ bots: "bad" }));
    const reopened = await freshStore();
    reopened.setInternalFeatureEnabled("agentChat", true);
    const { preferencesToSend } = await import("../../../platform/personal-preferences");
    expect(preferencesToSend().get("internal")?.value).toEqual({ agentChat: true });
  });

  it("keeps readable flags of other versions when one is changed", async () => {
    const backing = installLocalStorageStub();
    backing.set("zeros.internalFeatures", JSON.stringify({ later: true, bots: false }));
    const store = await freshStore();
    store.setInternalFeatureEnabled("agentChat", true);
    expect(JSON.parse(backing.get("zeros.internalFeatures")!)).toEqual({ later: true, bots: false, agentChat: true });
  });

  it("retains defaults without granting access when localStorage is unavailable", async () => {
    // Leave localStorage unstubbed so this exercises the Node test environment without usable storage.
    const store = await freshStore();
    expect(store.isInternalFeatureEnabled("bots")).toBe(true);
    expect(store.isInternalFeatureActive("bots")).toBe(false);
    expect(() =>
      store.setInternalFeatureEnabled("bots", true),
    ).not.toThrow();
  });
});
