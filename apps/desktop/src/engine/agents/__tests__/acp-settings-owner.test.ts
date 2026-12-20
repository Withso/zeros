import { describe, expect, it } from "vitest";
import { acpSettingsOwner } from "../acp-settings-owner";

const DEFAULT_ORG = "4f0c6a3e-1b2d-4c5e-8f90-0123456789ab";
const OTHER_ORG = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";

describe("acpSettingsOwner", () => {
  it("keys a device-owned workspace by the selected owner, the default organization included", () => {
    expect(acpSettingsOwner({ organizationId: null }, DEFAULT_ORG)).toBe(DEFAULT_ORG);
    expect(acpSettingsOwner({ organizationId: null }, OTHER_ORG)).toBe(OTHER_ORG);
    expect(acpSettingsOwner({}, DEFAULT_ORG)).toBe(DEFAULT_ORG);
  });

  it("keeps the device owner an older desktop sends", () => {
    expect(acpSettingsOwner({ organizationId: null }, "personal")).toBe("personal");
    expect(acpSettingsOwner({ organizationId: null }, undefined)).toBe("personal");
    expect(acpSettingsOwner(null, undefined)).toBe("personal");
    expect(acpSettingsOwner(null, DEFAULT_ORG)).toBe(DEFAULT_ORG);
  });

  it("keeps a historical organization-owned workspace with its organization", () => {
    expect(acpSettingsOwner({ organizationId: OTHER_ORG }, OTHER_ORG)).toBe(OTHER_ORG);
    expect(acpSettingsOwner({ organizationId: OTHER_ORG }, undefined)).toBe(OTHER_ORG);
    expect(() => acpSettingsOwner({ organizationId: OTHER_ORG }, DEFAULT_ORG)).toThrow("Workspace owner changed");
    expect(() => acpSettingsOwner({ organizationId: OTHER_ORG }, "personal")).toThrow("Workspace owner changed");
  });
});
