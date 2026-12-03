import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  clearSidebarResourceSummaryHint,
  readSidebarResourceSummaryHint,
  writeSidebarResourceSummaryHint,
  type SidebarResourceSummaryOwner,
} from "../sidebar-resource-summary-eligibility";
import * as preferences from "../../platform/personal-preferences";

const developer: SidebarResourceSummaryOwner = {
  accountId: "account-a",
  backendOrigin: "https://api.example.test",
};
const otherAccount: SidebarResourceSummaryOwner = {
  accountId: "account-b",
  backendOrigin: developer.backendOrigin,
};
const otherBackend: SidebarResourceSummaryOwner = {
  accountId: developer.accountId,
  backendOrigin: "https://other.example.test",
};

describe("sidebar resource-summary eligibility", () => {
  beforeEach(() => {
    const storage = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => void storage.set(key, value),
      removeItem: (key: string) => void storage.delete(key),
      clear: () => storage.clear(),
    });
    localStorage.clear();
    clearSidebarResourceSummaryHint();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("restores only the exact account and backend display hint", () => {
    expect(readSidebarResourceSummaryHint(developer)).toBe(false);
    expect(readSidebarResourceSummaryHint(null)).toBe(false);
    writeSidebarResourceSummaryHint(developer, true);

    expect(readSidebarResourceSummaryHint(developer)).toBe(true);
    expect(readSidebarResourceSummaryHint(otherAccount)).toBe(false);
    expect(readSidebarResourceSummaryHint(otherBackend)).toBe(false);
  });

  it("rejects malformed records and clears a revoked hint", () => {
    localStorage.setItem("zeros:sidebar-resource-summary:v1", "{malformed");
    expect(readSidebarResourceSummaryHint(developer)).toBe(false);
    localStorage.setItem("zeros:sidebar-resource-summary:v1", JSON.stringify({
      version: 1, owner: developer, showResourceSlot: "yes",
    }));
    expect(readSidebarResourceSummaryHint(developer)).toBe(false);

    writeSidebarResourceSummaryHint(developer, true);
    writeSidebarResourceSummaryHint(developer, false);
    expect(readSidebarResourceSummaryHint(developer)).toBe(false);
    expect(localStorage.getItem("zeros:sidebar-resource-summary:v1")).toBeNull();
  });

  it("fails closed when reading storage throws", () => {
    vi.stubGlobal("localStorage", {
      getItem: () => { throw new Error("storage unavailable"); },
    });
    expect(readSidebarResourceSummaryHint(developer)).toBe(false);
  });

  it("does not throw or keep exposing a hint when clearing storage throws", () => {
    writeSidebarResourceSummaryHint(developer, true);
    vi.spyOn(preferences, "writePreferenceCache").mockImplementation(() => {
      throw new Error("storage unavailable");
    });

    expect(() => clearSidebarResourceSummaryHint()).not.toThrow();
    expect(readSidebarResourceSummaryHint(developer)).toBe(false);
  });

  it("stores no role or account response fields", () => {
    writeSidebarResourceSummaryHint(developer, true);
    const raw = localStorage.getItem("zeros:sidebar-resource-summary:v1");
    expect(raw).toBeTruthy();
    expect(raw).not.toContain("staffRole");
    expect(raw).not.toContain("organizations");
    expect(raw).toContain("showResourceSlot");
  });
});
