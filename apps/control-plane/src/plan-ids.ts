// A new plan takes two releases: every running server first has to know it, and only then may an organization get it.
// Once the database's list has a plan that a server doesn't name, that server refuses every organization that has any plan.
export const PLAN_IDS = ["free", "lite", "pro", "max", "ultra", "internal"] as const;
export type PlanId = (typeof PLAN_IDS)[number];
