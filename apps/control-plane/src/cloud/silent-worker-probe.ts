import { setTimeout as delay } from "node:timers/promises";
import { isBoundLiveRoute, sameLiveRoute } from "./live-recovery.js";
import { dialWorker, WorkerConnectionFailure, type WorkerRoute } from "./worker-connection.js";
import type { RouteAnswer } from "./worker-reroute.js";

/** An explicit refusal can take ten seconds at the provider (worker-connection.ts); this leaves it room. */
export const SILENT_PROBE_DIAL_MS = 12_000;
const RETRY_MS = 2_000, REFUSALS = 2;

export type SilentWorkerProbeDeps = {
  route(id: string): Promise<WorkerRoute | null>;
  mint(workspaceId: string, bootId: string): string;
  /** Asks the machine provider for the route before the dials (worker-reroute.ts workerRouteQuestion). Only with
   * CLOUD_V2_FAST_WAKE_ENABLED, whose wakes trust a stored address. */
  confirm?(route: WorkerRoute): Promise<RouteAnswer>;
  dial?: typeof dialWorker;
  wait?: (ms: number) => Promise<void>;
};

/** Before a silent-worker stop (lifecycle.ts), whether nobody is home at the workspace's live worker route, dialed as
 * live recovery dials it. Only consecutive explicit gateway refusals (Boat reached the VM; nothing answers on the
 * worker's port) on a route that did not change count. A dial that connects, a timeout, a transport error, any other
 * refusal, or a route that cannot be read is no such proof, so the stop is skipped. With `confirm`, neither is a refusal
 * at an address the provider does not name again: another one is dialed by the next scan. */
export function silentWorkerProbe(deps: SilentWorkerProbeDeps): (workspaceId: string) => Promise<boolean> {
  const dial = deps.dial ?? dialWorker, wait = deps.wait ?? (ms => delay(ms));
  return async workspaceId => {
    try {
      const route = await deps.route(workspaceId);
      if (!route || !isBoundLiveRoute(route)) return false;
      if (deps.confirm && await deps.confirm(route) !== "same") return false;
      for (let attempt = 0; attempt < REFUSALS; attempt++) {
        if (attempt) await wait(RETRY_MS);
        try {
          const socket = await dial(route, deps.mint(workspaceId, route.bootId), { timeoutMs: SILENT_PROBE_DIAL_MS });
          socket.close(1000);
          return false;
        } catch (error) {
          if (!(error instanceof WorkerConnectionFailure) || error.reason !== "gateway") return false;
        }
      }
      return sameLiveRoute(route, await deps.route(workspaceId));
    } catch { return false; }
  };
}
