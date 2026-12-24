// @vitest-environment jsdom
// The account after a start without a network, as at login: remote access to this Mac waits for its first read.
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ me: vi.fn(), resync: vi.fn(), owner: "account" as string | null }));
vi.mock("../control-plane", () => ({
  CONTROL_PLANE_URL: "https://api.example.test",
  ControlPlaneError: class extends Error { constructor(readonly status: number, readonly code: string) { super(code); } },
  controlPlane: { me: mocks.me },
}));
vi.mock("../team-sync", () => ({ requestTeamResync: mocks.resync }));
vi.mock("../../../platform/account-presentation-cache", async original => ({ ...await original<object>(), getAccountPresentationOwner: () => mocks.owner }));

import { ControlPlaneError } from "../control-plane";
import { clearTeamStore, getTeamStoreState, refreshTeams } from "../team-store";

const me = { user: { id: "user", email: "user@example.test", displayName: "User", staffRole: "developer" }, organizations: [], teams: [] };
const offline = () => new TypeError("Failed to fetch"), noToken = () => new ControlPlaneError(401, "signed_out", "");
const later = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers();
  mocks.owner = "account";
  mocks.me.mockReset();
  clearTeamStore();
  mocks.resync.mockReset();
});
afterEach(() => { clearTeamStore(); vi.useRealTimers(); });

it.each([["no network", offline], ["no live token without one", noToken], ["the server is down", () => new ControlPlaneError(503, "unavailable", "")]])(
  "asks again by itself until the account was read once: %s", async (_, error) => {
    mocks.me.mockImplementation(async () => { throw error(); });
    await refreshTeams();
    await later(2_000 + 5_000 + 15_000);
    expect(mocks.me).toHaveBeenCalledTimes(4);
    mocks.me.mockResolvedValue(me);
    await later(30_000);
    expect(getTeamStoreState().me?.user.staffRole).toBe("developer");
    expect(mocks.resync).toHaveBeenCalled();
    await later(600_000);
    expect(mocks.me).toHaveBeenCalledTimes(5);
  });

it("asks at once when the network comes", async () => {
  mocks.me.mockImplementation(async () => { throw offline(); });
  await refreshTeams();
  await later(2_000 + 5_000 + 15_000);
  mocks.me.mockResolvedValue(me);
  window.dispatchEvent(new Event("online"));
  await later(0);
  expect(getTeamStoreState().me).not.toBeNull();
});

it.each<[string, () => void, () => Error]>([
  ["nobody is signed in", () => { mocks.owner = null; }, noToken], ["Zeros refused it", () => {}, () => new ControlPlaneError(403, "forbidden", "")],
])("doesn't when %s", async (_, set, error) => {
  set();
  mocks.me.mockImplementation(async () => { throw error(); });
  await refreshTeams();
  window.dispatchEvent(new Event("online"));
  await later(600_000);
  expect(mocks.me).toHaveBeenCalledTimes(1);
});

it("stops with the account it asked for, and leaves a later failure to the pages that show it", async () => {
  mocks.me.mockImplementation(async () => { throw offline(); });
  await refreshTeams();
  clearTeamStore();
  await later(600_000);
  expect(mocks.me).toHaveBeenCalledTimes(1);
  mocks.me.mockResolvedValueOnce(me);
  await refreshTeams();
  await refreshTeams();
  await later(600_000);
  expect(mocks.me).toHaveBeenCalledTimes(3);
});
