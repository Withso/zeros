import { z } from "zod";

const worker = z.enum(["workos", "security"]);
const intervals = z.partialRecord(worker, z.number().int().min(100).max(300_000));
export type WorkerPollIntervals = z.infer<typeof intervals>;

/** An explicit interval is a per-worker fallback override. Deadlines and
 * commit hints still wake sooner, and claims retain all their normal fences. */
export function loadWorkerPollIntervals(env: NodeJS.ProcessEnv): WorkerPollIntervals {
  try {
    const explicit = intervals.parse(JSON.parse(env.WORKER_POLL_INTERVALS_MS ?? "{}"));
    return explicit;
  } catch { throw new Error("Invalid worker polling intervals"); }
}

/** WORKER_EVENT_SCHEDULING (off | on, default off): event-driven background workers (worker-scheduler.ts WorkerWakes). */
export function loadWorkerEventScheduling(env: NodeJS.ProcessEnv): boolean {
  const value = env.WORKER_EVENT_SCHEDULING?.trim().toLowerCase() || "off";
  if (value !== "off" && value !== "on") throw new Error("Invalid environment: WORKER_EVENT_SCHEDULING must be off or on");
  return value === "on";
}

export function workerPollingOptions(intervals: WorkerPollIntervals | undefined, name: keyof WorkerPollIntervals): { intervalMs?: number } {
  const intervalMs = intervals?.[name];
  return intervalMs === undefined ? {} : { intervalMs };
}
