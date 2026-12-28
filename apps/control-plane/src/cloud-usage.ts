import { cloudMinutes } from "./plans.js";

export interface CloudUsagePeriod {
  workspaceId: string;
  userId: string | null;
  cpus: number;
  startedAt: Date;
  endedAt: Date | null;
  lastSeenAt: Date | null;
  boatStoppedAt: Date | null;
  firstMessageAt: Date | null;
  firstPersonActivityAt: Date | null;
}

interface UsageWindow {
  from: Date;
  until: Date;
  firstUse?: "message" | "message_or_activity";
  marginSeconds: number;
}

function timestamp(date: Date) {
  const value = date.getTime();
  if (!Number.isFinite(value)) throw new RangeError("Invalid usage timestamp");
  return value;
}

type MillisecondsBySize = Map<number, number>;

function add(sizes: MillisecondsBySize, cpus: number, elapsed: number) {
  sizes.set(cpus, (sizes.get(cpus) ?? 0) + elapsed);
}

function group(groups: Map<string, MillisecondsBySize>, id: string) {
  const sizes = groups.get(id) ?? new Map<number, number>();
  groups.set(id, sizes);
  return sizes;
}

// Keep elapsed milliseconds through the sum. A short run never costs a whole minute.
function totals(sizes: MillisecondsBySize) {
  let elapsed = 0, weighted = 0;
  const bySize = new Map<number, { seconds: number; cloudMinutes: number }>();
  for (const [cpus, ms] of sizes) {
    const cost = ms * cloudMinutes(cpus, 1);
    elapsed += ms;
    weighted += cost;
    bySize.set(cpus, { seconds: ms / 1_000, cloudMinutes: cost / 60_000 });
  }
  return { seconds: elapsed / 1_000, cloudMinutes: weighted / 60_000, bySize };
}

function groupedTotals(groups: Map<string, MillisecondsBySize>) {
  return new Map(Array.from(groups, ([id, sizes]) => [id, totals(sizes)] as const));
}

export function summarizeCloudUsage(periods: readonly CloudUsagePeriod[], window: UsageWindow & { asOf: Date }) {
  const from = timestamp(window.from), until = timestamp(window.until);
  const cutoff = Math.min(until, timestamp(window.asOf));
  const margin = window.marginSeconds * 1_000;
  if (from > until || !Number.isFinite(margin) || margin < 0) throw new RangeError("Invalid usage window");

  const organization: MillisecondsBySize = new Map();
  const members = new Map<string, MillisecondsBySize>();
  const workspaces = new Map<string, MillisecondsBySize>();
  for (const p of periods) {
    const first = Math.min(p.firstMessageAt ? timestamp(p.firstMessageAt) : Infinity,
      window.firstUse === "message_or_activity" && p.firstPersonActivityAt ? timestamp(p.firstPersonActivityAt) : Infinity);
    const started = timestamp(p.startedAt);
    const boat = p.boatStoppedAt ? timestamp(p.boatStoppedAt) : Infinity;
    const end = Math.min(cutoff, p.endedAt ? timestamp(p.endedAt) : Infinity,
      p.lastSeenAt ? timestamp(p.lastSeenAt) + margin : Infinity, boat >= started ? boat : Infinity);
    const elapsed = end - Math.max(started, from, first);
    if (elapsed <= 0) continue;
    add(organization, p.cpus, elapsed);
    add(group(workspaces, p.workspaceId), p.cpus, elapsed);
    if (p.userId !== null) add(group(members, p.userId), p.cpus, elapsed);
  }
  return { ...totals(organization), byMember: groupedTotals(members), byWorkspace: groupedTotals(workspaces) };
}
