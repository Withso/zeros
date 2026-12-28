export const PLAN_IDS = ["free", "lite", "pro", "max", "ultra", "internal"] as const;
export type PlanId = (typeof PLAN_IDS)[number];
