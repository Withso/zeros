import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Me, OrganizationSummary } from "../control-plane";

const state = vi.hoisted(() => ({ me: null as Me | null }));
vi.mock("../team-store", () => ({
  getTeamStoreState: () => ({ me: state.me }),
  useTeams: () => ({ me: state.me }),
}));
import {
  cloudWorkspaceAccountAccess,
  hasCloudWorkspaceAccountAccess,
  useCloudWorkspaceAccountAccess,
  useSignedInUserName,
} from "../cloud-workspace-account-access";

const organization = {
  id: "11111111-1111-4111-8111-111111111111",
  isPersonal: false,
  role: "member",
  workspaceCapabilities: { local: false, cloud: true },
} as OrganizationSummary;
function account(organizations = [organization]): Me {
  return {
    user: { id: "nonstaff-member", email: "fixture@example.test", displayName: null, staffRole: null },
    organizations,
    teams: organizations,
  };
}
function readHook() {
  let allowed = false;
  function Probe() {
    allowed = useCloudWorkspaceAccountAccess(organization.id);
    return null;
  }
  renderToStaticMarkup(createElement(Probe));
  return allowed;
}
beforeEach(() => { state.me = account(); });

describe("Cloud workspace account admission after rollout", () => {
  it("admits a nonstaff member without reading or setting a preference", () => {
    expect(hasCloudWorkspaceAccountAccess(organization.id)).toBe(true);
    expect(readHook()).toBe(true);
  });
  it("denies signed-out and cold accounts synchronously", () => {
    state.me = null;
    expect(hasCloudWorkspaceAccountAccess()).toBe(false);
    expect(hasCloudWorkspaceAccountAccess(organization.id)).toBe(false);
    expect(readHook()).toBe(false);
  });
  it("uses the target organization, never another organization's entitlement", () => {
    state.me = account([
      { ...organization, workspaceCapabilities: { local: false, cloud: false } },
      { ...organization, id: "22222222-2222-4222-8222-222222222222" },
    ]);
    expect(hasCloudWorkspaceAccountAccess(organization.id)).toBe(false);
    expect(readHook()).toBe(false);
    expect(hasCloudWorkspaceAccountAccess("22222222-2222-4222-8222-222222222222")).toBe(true);
  });
  it("keeps server-granted guests eligible for separate exact-document capability checks", () => {
    state.me = account([]);
    expect(hasCloudWorkspaceAccountAccess(organization.id)).toBe(true);
  });
  it("admits the account's own default organization only while its row offers cloud", () => {
    state.me = account([{ ...organization, isPersonal: true, isDefault: true, role: "owner" }]);
    expect(cloudWorkspaceAccountAccess(state.me, organization.id)).toBe(true);
    state.me = account([{ ...organization, isPersonal: true, isDefault: true, workspaceCapabilities: { local: true, cloud: false } }]);
    expect(cloudWorkspaceAccountAccess(state.me, organization.id)).toBe(false);
  });
  it("never treats another person's default organization as this account's cloud", () => {
    state.me = account([{ ...organization, isPersonal: true, isDefault: false }]);
    expect(cloudWorkspaceAccountAccess(state.me, organization.id)).toBe(false);
  });
  it("denies a member on Hold while Pro and free members keep access", () => {
    state.me = account([{ ...organization, seat: "hold" }]);
    expect(hasCloudWorkspaceAccountAccess(organization.id)).toBe(false);
    expect(readHook()).toBe(false);
    for (const seat of ["pro", "free"] as const) {
      state.me = account([{ ...organization, seat }]);
      expect(hasCloudWorkspaceAccountAccess(organization.id)).toBe(true);
    }
  });
  it("observes entitlement revocation and account replacement on the next read", () => {
    expect(readHook()).toBe(true);
    state.me = account([{ ...organization, workspaceCapabilities: { local: false, cloud: false } }]);
    expect(readHook()).toBe(false);
    state.me = null;
    expect(readHook()).toBe(false);
  });
});

describe("signed-in creator name", () => {
  const read = (userId: string | undefined) => {
    let value: string | null = "unset";
    function Probe() { value = useSignedInUserName(userId); return null; }
    renderToStaticMarkup(createElement(Probe));
    return value;
  };
  it("names the signed-in account only when it is the creator, preferring its display name over its email", () => {
    state.me = { ...account(), user: { ...account().user, displayName: "  Alex Rivera " } };
    expect(read("nonstaff-member")).toBe("Alex Rivera");
    expect(read("someone-else")).toBeNull();
    expect(read(undefined)).toBeNull();
    state.me = account();
    expect(read("nonstaff-member")).toBe("fixture@example.test");
    state.me = null;
    expect(read("nonstaff-member")).toBeNull();
  });
});
