import { canCreateOrganization } from "./authz.js";
import { PRO_ORGANIZATION_FREE_MEMBER_LIMIT, PRO_ORGANIZATION_MEMBER_LIMIT } from "./organization-seats.js";
import { rightsByPlan, rightsToday, type PlanRightsLine } from "./plan-rights.js";

type Member = PlanRightsLine & {
  creatorId: string | null;
  joinPosition: number;
  freeSince: string;
  revokedSince: string;
};

export interface StaffSnapshot {
  staff: { userId: string; givenPro: boolean; verifiedLogin: boolean }[];
  members: Member[];
  workspaces: { orgId: string; userId: string; id: string }[];
  turns: { orgId: string; userId: string; payerId: string | null; id: string }[];
}

type Membership = Pick<Member, "orgId" | "userId">;
type MembershipRight = Exclude<keyof ReturnType<typeof rightsToday>, "remainingInvites">;
type Loss = {
  userId: string;
  orgId?: string;
  right: MembershipRight | "createOrganization" | "previewSignIn" | "unscopedAgentLogin" | "seat";
};

function compare(a: string, b: string) { return a < b ? -1 : a > b ? 1 : 0; }

// Migration 0249 admits by join time, then ranks only admitted non-Pro members.
// Ending staff Pro sets revoked_at to the snapshot time, even for a long-time member.
function afterRevocation(group: Member[], losingPro: Set<string>) {
  const free = group.filter(m => m.joinPosition <= PRO_ORGANIZATION_MEMBER_LIMIT && (!m.pro || losingPro.has(m.userId)));
  const since = (m: Member) => losingPro.has(m.userId) ? m.revokedSince : m.freeSince;
  free.sort((a, b) => compare(since(a), since(b)) || compare(a.userId, b.userId));
  const admitted = new Set(free.slice(0, PRO_ORGANIZATION_FREE_MEMBER_LIMIT));
  return group.map((m): PlanRightsLine => {
    const pro = m.pro && !losingPro.has(m.userId);
    return {
      ...m, pro,
      seat: m.joinPosition > PRO_ORGANIZATION_MEMBER_LIMIT ? "hold" : pro ? "pro" : admitted.has(m) ? "free" : "hold",
      cloud: m.cloud && !(m.personal && m.creatorId && losingPro.has(m.creatorId)),
    };
  });
}

const key = (orgId: string, userId: string) => orgId + "/" + userId;

export function compareStaffPro(snapshot: StaffSnapshot, internal: readonly string[] = []) {
  const proposed = new Set(internal);
  const unplanned = new Map<string, Member[]>();
  const canCreate = new Set<string>(), canStartCloud = new Set<string>();
  for (const m of snapshot.members) {
    const plan = proposed.has(m.orgId) ? "internal" : m.plan;
    // A plan is in force on both sides. Removing a benefit cannot change its seats.
    if (plan) {
      const rights = rightsByPlan(m, plan);
      if (plan === "internal" && m.active) canCreate.add(m.userId);
      if (rights.createWorkspace) canStartCloud.add(m.userId);
    } else {
      const group = unplanned.get(m.orgId) ?? [];
      group.push(m);
      unplanned.set(m.orgId, group);
    }
  }

  function scenario(people: StaffSnapshot["staff"]) {
    const losses: Loss[] = [];
    const losingPro = new Set<string>();
    for (const { userId, givenPro, verifiedLogin } of people) {
      if (givenPro) continue;
      losingPro.add(userId);
      if (!canCreateOrganization({ pro: givenPro, internal: canCreate.has(userId) }))
        losses.push({ userId, right: "createOrganization" });
      // Without personal Pro, only a plan can still allow Cloud in an active place.
      if (!canStartCloud.has(userId)) {
        if (verifiedLogin) losses.push({ userId, right: "unscopedAgentLogin" });
        losses.push({ userId, right: "previewSignIn" });
      }
    }

    const held = new Set<string>(), lostAccess = new Set<string>();
    for (const group of unplanned.values()) {
      if (!group.some(m => losingPro.has(m.userId) || (m.personal && m.creatorId && losingPro.has(m.creatorId)))) continue;
      const after = afterRevocation(group, losingPro);
      for (const [i, m] of group.entries()) {
        const { orgId, userId } = m;
        const next = after[i]!;
        if (m.seat !== "hold" && next.seat === "hold") {
          held.add(key(orgId, userId));
          losses.push({ orgId, userId, right: "seat" });
        }
        const before = rightsToday(m), remaining = rightsToday(next);
        if (before.openWorkspace && !remaining.openWorkspace) lostAccess.add(key(orgId, userId));
        for (const right of Object.keys(before) as (keyof typeof before)[]) {
          if (right !== "remainingInvites" && before[right] && !remaining[right]) losses.push({ orgId, userId, right });
        }
      }
    }
    const affected = ({ orgId, userId }: Membership) => lostAccess.has(key(orgId, userId)) || held.has(key(orgId, userId));
    return {
      losses,
      workspaces: snapshot.workspaces.filter(w => held.has(key(w.orgId, w.userId))).map(w => w.id),
      // A sender may be detached while the payer continues. Count affected turns once.
      turns: snapshot.turns.filter(t => affected(t) || (t.payerId && affected({ orgId: t.orgId, userId: t.payerId }))).map(t => t.id),
    };
  }
  return {
    individually: snapshot.staff.map(person => ({ userId: person.userId, ...scenario([person]) })),
    together: scenario(snapshot.staff),
  };
}
