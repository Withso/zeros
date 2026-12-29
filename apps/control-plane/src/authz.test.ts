import { describe, expect, it } from "vitest";

import {
  canCreateOrganization,
  requireOrganizationCreationCapability,
  requireStaffRole,
} from "./authz.js";

describe("staff capability boundaries", () => {
  it("allows only the exact staff role requested by a privileged operation", () => {
    expect(requireStaffRole("support_admin", "support_admin")).toBe(
      "support_admin",
    );

    for (const role of [null, "developer"] as const) {
      expect(() => requireStaffRole(role, "support_admin")).toThrow(
        expect.objectContaining({ status: 404, code: "not_found" }),
      );
    }
  });

  it("allows organization creation with account Pro or an eligible Internal membership", () => {
    expect(canCreateOrganization({ pro: false, internal: true })).toBe(true);
    expect(canCreateOrganization({ pro: true, internal: false })).toBe(true);
    expect(canCreateOrganization({ pro: false, internal: false })).toBe(false);
    expect(() => requireOrganizationCreationCapability({ pro: true, internal: false })).not.toThrow();
    expect(() => requireOrganizationCreationCapability({ pro: false, internal: false })).toThrow(
      expect.objectContaining({ status: 403, code: "pro_required" }),
    );
  });
});
