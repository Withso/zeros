import type { Tx } from "./db.js";
import { PLAN_IDS, type PlanId } from "./plan-ids.js";

export type OrganizationPlanBasis = { basis: "given"; plan: PlanId } | { basis: "account_pro" };

function basis(value: unknown): OrganizationPlanBasis {
  // Absence preserves account-level Pro, including its expiry and seat rules.
  if (value === null) return { basis: "account_pro" };
  const plan = PLAN_IDS.find(id => id === value);
  if (!plan) throw new Error("Unknown organization plan");
  return { basis: "given", plan };
}

export async function organizationPlan(tx: Tx, orgId: string): Promise<OrganizationPlanBasis> {
  const { rows } = await tx.query<{ plan: unknown }>(
    "SELECT public.organization_plan_at($1, now()) AS plan", [orgId],
  );
  return basis(rows[0]?.plan);
}

export async function organizationPlans(tx: Tx, orgIds: readonly string[]): Promise<Map<string, OrganizationPlanBasis>> {
  if (!orgIds.length) return new Map();
  const { rows } = await tx.query<{ org_id: string; plan: unknown }>(
    `SELECT org_id, public.organization_plan_at(org_id, now()) AS plan
     FROM unnest($1::uuid[]) AS requested(org_id)`, [orgIds],
  );
  return new Map(rows.map(row => [row.org_id, basis(row.plan)]));
}
