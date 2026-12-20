import { beforeEach, describe, expect, it, vi } from "vitest";

const flags = vi.hoisted(() => ({ unified: true, cloud: true }));
vi.mock("../../../config/release-channel", async (original) => ({
  ...(await original<typeof import("../../../config/release-channel")>()),
  isFeatureEnabled: (feature: string) =>
    feature === "unified-workspaces" ? flags.unified : feature === "cloud-workspaces" ? flags.cloud : true,
}));

import { normalizeOrganizationSummary } from "../organization-summary";
import { accountCloudOrganizations, cloudOrganizationFor, defaultOrganizationCloud, usableCloudOrganization } from "../cloud-owner";
import { desktopOrganizationChoices, PERSONAL_ORGANIZATION } from "../personal-organization";
import {
  accountSnapshot,
  DEFAULT_ORGANIZATION_ID,
  defaultOrganizationRow,
  TEAM_ORGANIZATION_ID,
  teamOrganizationRow,
} from "../../../harnesses/default-organization-fixture";

beforeEach(() => { flags.unified = true; flags.cloud = true; });

describe("a default organization row", () => {
  it("keeps the cloud and seat it is sent; without cloud it has no seat", () => {
    expect(normalizeOrganizationSummary(defaultOrganizationRow({ cloud: true, seat: "pro" })))
      .toMatchObject({ isPersonal: true, isDefault: true, workspaceCapabilities: { local: true, cloud: true }, seat: "pro" });
    expect(normalizeOrganizationSummary({ ...defaultOrganizationRow({ cloud: true }), seat: undefined }).seat).toBe("free");
    const local = normalizeOrganizationSummary(defaultOrganizationRow());
    expect(local.workspaceCapabilities.cloud).toBe(false);
    expect(local).not.toHaveProperty("seat");
  });
});

describe("cloudOrganizationFor", () => {
  const organization = normalizeOrganizationSummary(teamOrganizationRow());

  it("is the selection itself, a default organization only while it offers cloud", () => {
    const withCloud = normalizeOrganizationSummary(defaultOrganizationRow({ cloud: true }));
    expect(cloudOrganizationFor(withCloud)).toBe(withCloud);
    expect(cloudOrganizationFor(normalizeOrganizationSummary(defaultOrganizationRow()))).toBeNull();
    expect(cloudOrganizationFor(organization)).toBe(organization);
    expect(cloudOrganizationFor(PERSONAL_ORGANIZATION)).toBeNull();
    expect(cloudOrganizationFor(null)).toBeNull();
  });

  it("needs the owner's Pro to build and create in a default organization, not in another organization", () => {
    expect(usableCloudOrganization(normalizeOrganizationSummary(defaultOrganizationRow({ cloud: true, seat: "pro" })))?.id).toBe(DEFAULT_ORGANIZATION_ID);
    expect(usableCloudOrganization(normalizeOrganizationSummary(defaultOrganizationRow({ cloud: true, seat: "free" })))).toBeNull();
    expect(usableCloudOrganization({ ...organization, seat: "free" })?.id).toBe(TEAM_ORGANIZATION_ID);
  });
});

describe("the account's default organization as a cloud owner", () => {
  it("resolves with unified-workspaces and cloud workspaces, from this account's own row", () => {
    const account = accountSnapshot([defaultOrganizationRow({ cloud: true }), teamOrganizationRow()]);
    expect(defaultOrganizationCloud(account)).toMatchObject({ id: DEFAULT_ORGANIZATION_ID, seat: "pro" });
    expect(defaultOrganizationCloud(account)).toBe(defaultOrganizationCloud(account));
    expect(accountCloudOrganizations(account).map(org => org.id)).toEqual([DEFAULT_ORGANIZATION_ID, TEAM_ORGANIZATION_ID]);
  });

  it.each([
    ["unified-workspaces is off", () => { flags.unified = false; }, true],
    ["cloud workspaces are off in this build", () => { flags.cloud = false; }, true],
    ["the row does not offer cloud", () => {}, false],
  ] as const)("is null when %s", (_name, set, cloud) => {
    set();
    const account = accountSnapshot([defaultOrganizationRow({ cloud }), teamOrganizationRow()]);
    expect(defaultOrganizationCloud(account)).toBeNull();
    expect(accountCloudOrganizations(account).map(org => org.id)).toEqual([TEAM_ORGANIZATION_ID]);
  });

  it("is null signed out or without a user", () => {
    expect(defaultOrganizationCloud(null)).toBeNull();
    const account = accountSnapshot([defaultOrganizationRow({ cloud: true })]);
    expect(defaultOrganizationCloud({ ...account, user: { ...account.user, id: "" } })).toBeNull();
  });

  it("never resolves another person's default organization", () => {
    const other = { ...defaultOrganizationRow({ cloud: true, id: TEAM_ORGANIZATION_ID }), isDefault: false };
    const account = accountSnapshot([defaultOrganizationRow(), other]);
    expect(defaultOrganizationCloud(account)).toBeNull();
    expect(desktopOrganizationChoices(account).map(org => org.id)).toEqual([DEFAULT_ORGANIZATION_ID, TEAM_ORGANIZATION_ID]);
  });
});
