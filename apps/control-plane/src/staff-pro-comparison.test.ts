import { describe, expect, it } from "vitest";
import { compareStaffPro, type StaffSnapshot } from "./staff-pro-comparison.js";

function group(staffCount: number, freeCount: number): StaffSnapshot {
  const staff = Array.from({ length: staffCount }, (_, i) => ({ userId: "staff" + i, givenPro: false, verifiedLogin: true }));
  return {
    staff, workspaces: [], turns: [],
    members: Array.from({ length: staffCount + freeCount }, (_, i) => ({
      orgId: "shared", userId: staff[i]?.userId ?? "member" + i, role: i ? "member" : "owner",
      personal: false, ownPersonal: false, personalCloud: true, creatorId: "staff0",
      active: true, verifiedLogin: true, givenPro: false, staffPro: !!staff[i], pro: !!staff[i],
      seat: staff[i] ? "pro" : "free", cloud: true, position: i + 1, joinPosition: i + 1,
      freeSince: String(i).padStart(2, "0"), revokedSince: "99", members: staffCount + freeCount,
      pendingInvitations: 0, plan: null,
    })),
  };
}

describe("removing only the staff benefit", () => {
  it("compares each person alone and everyone together with all colleagues in seat order", () => {
    const data = group(2, 4);
    data.members.reverse();
    const held = { orgId: "shared", userId: "staff1" };
    data.workspaces.push({ ...held, id: "stopped" }, { ...held, userId: "staff0", id: "kept" });
    data.turns.push({ ...held, id: "both", payerId: "staff1" },
      { ...held, id: "sender", payerId: "staff0" }, { ...held, id: "payer", userId: "member2", payerId: "staff1" });
    const { individually, together } = compareStaffPro(data);
    for (const result of individually) {
      expect(result.losses.map(l => l.right)).not.toContain("seat");
      expect(result.workspaces).toEqual([]);
      expect(result.turns).toEqual([]);
    }
    expect(together.losses.filter(l => l.right === "seat")).toEqual([{ ...held, right: "seat" }]);
    expect(together.workspaces).toEqual(["stopped"]);
    expect(together.turns).toEqual(["both", "sender", "payer"]);
  });

  it("keeps the account when there is a separate grant, even in an unplanned organization", () => {
    const data = group(1, 5);
    data.staff[0]!.givenPro = data.members[0]!.givenPro = true;
    expect(compareStaffPro(data).together).toEqual({ losses: [], workspaces: [], turns: [] });
  });

  it("keeps preview sign-in with Internal and reports no losses when it covers every space", () => {
    const data = group(1, 0);
    data.members.push({ ...data.members[0]!, orgId: "private", personal: true, ownPersonal: true });
    const before = structuredClone(data);
    const rights = (...ids: string[]) => compareStaffPro(data, ids).together.losses;
    expect(rights()).toContainEqual({ userId: "staff0", right: "createOrganization" });
    expect(rights("shared")).toContainEqual({ userId: "staff0", orgId: "private", right: "openWorkspace" });
    const preview = { userId: "staff0", right: "previewSignIn" };
    expect(rights()).toContainEqual(preview);
    expect(rights("shared")).not.toContainEqual(preview);
    expect(rights("shared", "private")).toEqual([]);
    expect(data).toEqual(before);
  });

  it("includes people with no memberships and respects current plans", () => {
    const data = group(1, 0);
    data.members[0]!.plan = "pro";
    data.staff.push({ userId: "alone", verifiedLogin: false, givenPro: false });
    const { together } = compareStaffPro(data);
    expect(together.losses.filter(l => l.right === "createOrganization")).toHaveLength(2);
    expect(together.losses.some(l => l.orgId || l.right === "unscopedAgentLogin")).toBe(false);
  });
});
