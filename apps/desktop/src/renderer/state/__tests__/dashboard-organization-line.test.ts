import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const opened = vi.hoisted(() => ({ urls: [] as string[], auth: "authenticated", sections: [] as string[] }));
vi.mock("../../features/settings/settings-navigation", () => ({
  requestUserSettingsSection: (section: string) => { opened.sections.push(section); },
}));
vi.mock("../../platform/app", async (original) => ({
  ...(await original<typeof import("../../platform/app")>()),
  shellOpenUrl: async (url: string) => { opened.urls.push(url); },
}));
vi.mock("../../features/auth", () => ({ useAuth: () => ({ status: opened.auth }) }));
vi.mock("../organization-roster", () => ({
  useOrganizationRoster: () => [
    { id: "u1", name: "Maya Lin", avatarUrl: null, role: "owner" },
    { id: "u2", name: "Jo", avatarUrl: "https://avatars.example.test/jo.png", role: "member" },
  ],
}));

import { DashboardOrganizationLine, OrganizationLineView } from "../../features/dashboard/dashboard-organization-line";
import { openOrganizationManagement } from "../../features/team/organization-switcher";
import { normalizeOrganizationSummary } from "../../features/team/organization-summary";
import { PERSONAL_ORGANIZATION } from "../../features/team/personal-organization";
import { defaultOrganizationRow, teamOrganizationRow } from "../../harnesses/default-organization-fixture";

const team = normalizeOrganizationSummary(teamOrganizationRow());

beforeEach(() => {
  opened.urls = [];
  opened.sections = [];
  opened.auth = "authenticated";
});

describe("Home's organization line", () => {
  it("names the organization, shows member faces and the count, and offers Manage organization", () => {
    const html = renderToStaticMarkup(createElement(DashboardOrganizationLine, { organization: team, active: true }));
    expect(html).toContain("data-dashboard-organization");
    expect(html).toContain(team.name);
    expect(html).toContain("2 members");
    expect(html).toContain('aria-label="2 members. Open members"');
    expect(html).toContain(">ML<");
    expect(html).toContain("Manage organization");
  });

  it("shows nothing for Local, or while signed out", () => {
    expect(renderToStaticMarkup(createElement(DashboardOrganizationLine, { organization: PERSONAL_ORGANIZATION, active: true }))).toBe("");
    expect(renderToStaticMarkup(createElement(DashboardOrganizationLine, { organization: null, active: true }))).toBe("");
    opened.auth = "unauthenticated";
    expect(renderToStaticMarkup(createElement(DashboardOrganizationLine, { organization: team, active: true }))).toBe("");
  });

  it("leaves out the faces until the roster arrives, and says one member", () => {
    const props = { organization: team, name: "Acme", external: true, onManage: () => {}, onOpenMembers: () => {} };
    const loading = renderToStaticMarkup(createElement(OrganizationLineView, { ...props, members: null }));
    expect(loading).not.toContain("member");
    expect(loading).toContain("Manage organization");
    const one = renderToStaticMarkup(createElement(OrganizationLineView, {
      ...props, members: [{ id: "u1", name: "Maya", avatarUrl: null, role: "owner" }],
    }));
    expect(one).toContain("1 member<");
  });
});

describe("where the line's buttons lead", () => {
  it("opens the web dashboard's Members for faces and General for Manage", () => {
    openOrganizationManagement(team, "members", undefined);
    openOrganizationManagement(team, "general", undefined);
    expect(new URL(opened.urls[0]!).searchParams.get("section")).toBe("members");
    expect(new URL(opened.urls[0]!).searchParams.get("organization")).toBe(team.id);
    expect(new URL(opened.urls[1]!).searchParams.get("section")).toBe("general");
  });

  it("opens Settings' members for an organization managed there", () => {
    const openSettings = vi.fn();
    openOrganizationManagement(normalizeOrganizationSummary(defaultOrganizationRow()), "members", openSettings);
    expect(openSettings).toHaveBeenCalledOnce();
    expect(opened.urls).toEqual([]);
    expect(opened.sections).toEqual(["org-members"]);
  });
});
