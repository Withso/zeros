// A new organization is announced once with a Switch action, tagged New in the
// switcher until seen or selected, and never selected automatically.
import { beforeEach, describe, expect, it, vi } from "vitest";

const toasts = vi.hoisted(() => [] as { message: string; action?: { label: string; onClick: () => void } }[]);
vi.mock("../../../shared/ui/primitives/elements", () => ({
  toast: { success: (message: string, options?: { action?: { label: string; onClick: () => void } }) => { toasts.push({ message, action: options?.action }); return 1; } },
}));
vi.mock("../control-plane", async (original) => ({
  ...(await original<typeof import("../control-plane")>()),
  CONTROL_PLANE_URL: "https://api.example.test",
}));
vi.mock("../team-sync", () => ({ requestTeamResync: vi.fn() }));
vi.mock("../../../state/organization-navigation", () => ({ restoreOrganizationDestination: vi.fn() }));

const storage = new Map<string, string>();
(globalThis as typeof globalThis & { localStorage: Storage }).localStorage = {
  getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => void storage.set(key, value),
  removeItem: (key) => void storage.delete(key), clear: () => storage.clear(),
  key: (index) => [...storage.keys()][index] ?? null, get length() { return storage.size; },
};

const { acceptOrganizationSnapshot, clearTeamStore } = await import("../team-store");
const { getActiveTeamId } = await import("../active-team");
const arrivals = await import("../organization-arrivals");
const { accountSnapshot, defaultOrganizationRow, teamOrganizationRow, TEAM_ORGANIZATION_ID } =
  await import("../../../harnesses/default-organization-fixture");

const USER = "user-arrivals";
const NORTHWIND = "7ea40170-0000-4000-8000-000000000009";
const before = () => accountSnapshot([defaultOrganizationRow(), teamOrganizationRow()], USER);
const after = () => accountSnapshot([defaultOrganizationRow(), teamOrganizationRow(), teamOrganizationRow({ id: NORTHWIND, name: "Northwind" })], USER);
function fresh(): readonly string[] {
  const raw = JSON.parse(storage.get([...storage.keys()].find((key) => key.endsWith("organization:arrivals-v1"))!) ?? "{}") as {
    accounts?: { userId: string; fresh: string[] }[];
  };
  return raw.accounts?.find((account) => account.userId === USER)?.fresh ?? [];
}

beforeEach(() => {
  storage.clear();
  toasts.length = 0;
  clearTeamStore();
  arrivals.resetOrganizationArrivalsForTests();
});

describe("new organizations", () => {
  it("seeds the first snapshot silently, then announces one that appears", () => {
    acceptOrganizationSnapshot(before());
    expect(toasts).toEqual([]);
    const active = getActiveTeamId();
    acceptOrganizationSnapshot(after());
    expect(toasts.map((toast) => toast.message)).toEqual(["You joined Northwind"]);
    expect(toasts[0]!.action?.label).toBe("Switch");
    expect(getActiveTeamId()).toBe(active);
    expect(fresh()).toEqual([NORTHWIND]);
  });

  it("announces each organization once, and an empty reply changes nothing", () => {
    acceptOrganizationSnapshot(before());
    acceptOrganizationSnapshot(after());
    acceptOrganizationSnapshot(after());
    acceptOrganizationSnapshot(accountSnapshot([], USER));
    acceptOrganizationSnapshot(after());
    expect(toasts).toHaveLength(1);
    expect(fresh()).toEqual([NORTHWIND]);
  });

  it("counts several at once without a Switch", () => {
    acceptOrganizationSnapshot(accountSnapshot([defaultOrganizationRow()], USER));
    acceptOrganizationSnapshot(after());
    expect(toasts.map((toast) => toast.message)).toEqual(["You joined 2 organizations"]);
    expect(toasts[0]!.action).toBeUndefined();
  });

  it("clears New when seen or selected, and Switch selects it", async () => {
    acceptOrganizationSnapshot(before());
    acceptOrganizationSnapshot(after());
    arrivals.acknowledgeOrganizations(USER, [TEAM_ORGANIZATION_ID]);
    expect(fresh()).toEqual([NORTHWIND]);
    toasts[0]!.action!.onClick();
    expect(fresh()).toEqual([]);
    await vi.waitFor(() => expect(getActiveTeamId()).toBe(NORTHWIND));
  });

  it("is new again after leaving and joining again", () => {
    acceptOrganizationSnapshot(before());
    acceptOrganizationSnapshot(after());
    arrivals.acknowledgeOrganizations(USER, [NORTHWIND]);
    acceptOrganizationSnapshot(before());
    arrivals.resetOrganizationArrivalsForTests();
    acceptOrganizationSnapshot(after());
    expect(toasts).toHaveLength(2);
    expect(fresh()).toEqual([NORTHWIND]);
  });
});
