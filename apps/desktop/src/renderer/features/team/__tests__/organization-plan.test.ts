import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const opened = vi.hoisted(() => vi.fn(async (_url: string) => {}));
vi.mock("../../../platform/app", () => ({ shellOpenUrl: opened }));
import { canUpgradeToPro, openUpgradeToPro, organizationPlanLabel, UpgradeToProButton } from "../organization-plan";
import { PERSONAL_ORGANIZATION } from "../personal-organization";

const id = "11111111-1111-4111-8111-111111111111";
beforeEach(() => opened.mockClear());

describe("plan in the account menu", () => {
  it.each([["pro", "Pro"], ["free", "Free"], ["hold", "Hold"]] as const)("labels a %s seat %s", (seat, label) => {
    expect(organizationPlanLabel({ id, seat })).toBe(label);
  });

  it("shows no plan for Local or a seat the server did not report", () => {
    expect(organizationPlanLabel(PERSONAL_ORGANIZATION)).toBeNull();
    expect(organizationPlanLabel({ ...PERSONAL_ORGANIZATION, seat: "free" })).toBeNull();
    expect(organizationPlanLabel({ id })).toBeNull();
    expect(organizationPlanLabel(null)).toBeNull();
  });

  it("offers Upgrade to Pro only for Free and Hold seats of an account organization", () => {
    expect(canUpgradeToPro({ id, seat: "free" })).toBe(true);
    expect(canUpgradeToPro({ id, seat: "hold" })).toBe(true);
    expect(canUpgradeToPro({ id, seat: "pro" })).toBe(false);
    expect(canUpgradeToPro({ id })).toBe(false);
    expect(canUpgradeToPro({ ...PERSONAL_ORGANIZATION, seat: "free" })).toBe(false);
    expect(renderToStaticMarkup(createElement(UpgradeToProButton, { organization: { id, seat: "free" } }))).toContain("Upgrade to Pro");
    expect(renderToStaticMarkup(createElement(UpgradeToProButton, { organization: { id, seat: "pro" } }))).toBe("");
  });

  it("opens the organization's billing section", () => {
    openUpgradeToPro(id);
    const url = new URL(opened.mock.calls[0]![0]);
    expect(url.searchParams.get("organization")).toBe(id);
    expect(url.searchParams.get("section")).toBe("billing");
  });
});
