import type { CloudPlanObservation } from "@zeros/protocol/cloud-v2-relay";

export type PlanObservation = Omit<CloudPlanObservation, "loginRevision" | "contextId">;
type Window = NonNullable<PlanObservation["windows"]>[number];
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

function window(id: string, percent: unknown, reset: unknown): Window {
  return { id, usedPercent: typeof percent === "number" && percent >= 0 && percent <= 100 ? percent : null,
    resetsAt: typeof reset === "number" && Number.isInteger(reset) && reset > 0 && reset <= 4_102_444_800 ? reset * 1000 : null };
}

export function claudePlanUsage(value: unknown): PlanObservation | null {
  const info = record(value);
  if (info.errorCode || info.limitScope || (info.status !== "allowed" && info.status !== "allowed_warning" && info.status !== "rejected")) return null;
  const id = info.rateLimitType === "five_hour" ? "five-hour" : info.rateLimitType === "seven_day" ? "weekly" : null;
  if (!id) return null;
  const percent = typeof info.utilization === "number" ? info.utilization * 100 : null;
  return { provider: "claude", plan: null, observedAt: Date.now(), windows: [window(id, percent, info.resetsAt)] };
}

/** Codex sends sparse updates. Reusing a merged snapshot would give an absent window a fresh observation time. */
export function codexPlanUsage(value: unknown): PlanObservation | null {
  const info = record(value);
  if (info.limitId && info.limitId !== "codex") return null;
  const windows: Window[] = [];
  for (const raw of [info.primary, info.secondary]) {
    const item = record(raw);
    const id = item.windowDurationMins === 300 ? "five-hour" : item.windowDurationMins === 10080 ? "weekly" : null;
    if (id && !windows.some(w => w.id === id)) windows.push(window(id, item.usedPercent, item.resetsAt));
  }
  const plan = typeof info.planType === "string" && info.planType !== "unknown" && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(info.planType)
    ? info.planType : null;
  return windows.length || plan ? { provider: "codex", plan, observedAt: Date.now(), windows: windows.length ? windows : null } : null;
}
