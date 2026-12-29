// For every numeric limit, 0 means not included and null means unlimited.
import type { PlanId } from "./plan-ids.js";
export { PLAN_IDS, type PlanId } from "./plan-ids.js";

export const MACHINE_SIZES = [
  { cpus: 2, memoryGb: 4, cloudMinutesPerMinute: 1 },
  { cpus: 4, memoryGb: 8, cloudMinutesPerMinute: 2 },
  { cpus: 8, memoryGb: 16, cloudMinutesPerMinute: 4 },
  { cpus: 16, memoryGb: 32, cloudMinutesPerMinute: 12 },
] as const;

interface OrganizationPlan {
  cloudMinutesPerMonth: number | null;
  largestMachineCpus: 0 | (typeof MACHINE_SIZES)[number]["cpus"];
  cloudMemoryGbAtOnce: number | null;
  otherComputers: number | null;
  // Trial limits for fair use of the connection.
  connectionMessagesPerMonth: number | null;
  storageBytes: number | null;
  members: number | null;
  cloudBots: boolean;
}

const GB = 1_000_000_000;

export const ORGANIZATION_PLANS = {
  free: {
    cloudMinutesPerMonth: 0,
    largestMachineCpus: 0,
    cloudMemoryGbAtOnce: 0,
    otherComputers: 0,
    connectionMessagesPerMonth: 0,
    storageBytes: 0,
    members: 1,
    cloudBots: false,
  },
  lite: {
    cloudMinutesPerMonth: 17_000,
    largestMachineCpus: 4,
    cloudMemoryGbAtOnce: 64,
    otherComputers: null,
    connectionMessagesPerMonth: 100_000_000,
    storageBytes: 10 * GB,
    members: 3,
    cloudBots: true,
  },
  pro: {
    cloudMinutesPerMonth: 60_000,
    largestMachineCpus: 8,
    cloudMemoryGbAtOnce: 128,
    otherComputers: null,
    connectionMessagesPerMonth: 300_000_000,
    storageBytes: 50 * GB,
    members: null,
    cloudBots: true,
  },
  max: {
    cloudMinutesPerMonth: 200_000,
    largestMachineCpus: 16,
    cloudMemoryGbAtOnce: 512,
    otherComputers: null,
    connectionMessagesPerMonth: 500_000_000,
    storageBytes: 250 * GB,
    members: null,
    cloudBots: true,
  },
  ultra: {
    cloudMinutesPerMonth: 420_000,
    largestMachineCpus: 16,
    cloudMemoryGbAtOnce: 1_024,
    otherComputers: null,
    connectionMessagesPerMonth: 1_000_000_000,
    storageBytes: 1_000 * GB,
    members: null,
    cloudBots: true,
  },
  internal: {
    cloudMinutesPerMonth: null,
    largestMachineCpus: 16,
    cloudMemoryGbAtOnce: null,
    otherComputers: null,
    connectionMessagesPerMonth: null,
    storageBytes: null,
    members: null,
    cloudBots: true,
  },
} as const satisfies Record<PlanId, OrganizationPlan>;

export function planAllowsMachine(plan: PlanId, cpus: number): boolean {
  return MACHINE_SIZES.some(size => size.cpus === cpus) && cpus <= ORGANIZATION_PLANS[plan].largestMachineCpus;
}

export function cloudMinutes(cpus: number, minutes: number): number {
  if (!Number.isFinite(minutes) || minutes < 0) throw new RangeError("Invalid elapsed minutes");
  const size = MACHINE_SIZES.find(machine => machine.cpus === cpus);
  if (!size) throw new RangeError(`Unknown machine size: ${cpus} CPUs`);
  return minutes * size.cloudMinutesPerMinute;
}
