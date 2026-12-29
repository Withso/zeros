import { randomUUID } from "node:crypto";
import type { CloudV2Compute } from "./boat.js";
import { CLOUD_V2_WORKER_PORT } from "./contract.js";
import type { CloudV2Store } from "./store.js";
import type { WorkerConnectionFailure, WorkerRoute } from "./worker-connection.js";

export type WorkerRerouteDeps = {
  compute: Pick<CloudV2Compute, "hostPort">;
  store: Pick<CloudV2Store, "replaceWorkerRoute">;
  sealPortToken(token: string, workspaceId: string): unknown;
};

/** What a stored address may answer when the gateway no longer knows it or its key: Boat redirects some requests instead
 * of refusing them. */
const FORGOTTEN = new Set([301, 302, 303, 307, 308, 401, 403, 404]);
/** Whether a failed dial looks like that. One that hangs says the same. */
export function addressForgotten(error: WorkerConnectionFailure): boolean {
  return error.reason === "timeout" || error.status !== undefined && FORGOTTEN.has(error.status);
}

/** What the machine provider says of a stored address: still the same, another one (kept), or no answer. */
export type RouteAnswer = "same" | "changed" | "unknown";
/** A question that takes longer than this has no answer. */
export const ROUTE_QUESTION_MS = 30_000;

/** Keeps the address the provider named while the workspace still runs on that machine, in the same start. */
function keep(deps: WorkerRerouteDeps, route: WorkerRoute, sandboxId: string, hosted: { url: string; token: string }): Promise<boolean> {
  return deps.store.replaceWorkerRoute(route.workspace.id, sandboxId, hosted.url, deps.sealPortToken(hosted.token, route.workspace.id),
    ...(route.stopGeneration === undefined ? [] : [route.stopGeneration]));
}

/** The relay's second request for a running workspace's route, as the create asks for it: the same address and token
 * coming back need nothing stored; a different one is kept while the workspace still runs on that machine, in the same start. Resolves
 * whether the route is now current. */
export function workerReroute(deps: WorkerRerouteDeps): (route: WorkerRoute) => Promise<boolean> {
  return async route => {
    const sandboxId = route.workspace.boatSandboxId;
    if (!sandboxId || route.workspace.state !== "running" || !route.url || !route.token) return false;
    const hosted = await deps.compute.hostPort(sandboxId, { port: CLOUD_V2_WORKER_PORT, localhost: true, title: "Zeros worker" });
    if (hosted.url === route.url && hosted.token === route.token) return true;
    return keep(deps, route, sandboxId, hosted);
  };
}

/** The question about a stored address that refused a dial: one that leads nowhere refuses just as a dead worker's does,
 * so it is asked before a machine counts as lost, and before that address is dialed again and again. Never throws: whatever keeps it from an answer is "unknown". It has a key of its own each time, so the
 * answer cannot be a repeat of an earlier one. */
export function workerRouteQuestion(deps: WorkerRerouteDeps): (route: WorkerRoute, signal?: AbortSignal) => Promise<RouteAnswer> {
  return async (route, signal) => {
    const sandboxId = route.workspace.boatSandboxId;
    if (!sandboxId || route.workspace.state !== "running" || !route.url || !route.token) return "unknown";
    try {
      const deadline = AbortSignal.timeout(ROUTE_QUESTION_MS);
      const hosted = await deps.compute.hostPort(sandboxId, { port: CLOUD_V2_WORKER_PORT, localhost: true, title: "Zeros worker",
        key: `${sandboxId}:host:${CLOUD_V2_WORKER_PORT}:${randomUUID()}`, signal: signal ? AbortSignal.any([signal, deadline]) : deadline });
      if (hosted.url === route.url && hosted.token === route.token) return "same";
      await keep(deps, route, sandboxId, hosted);
      return "changed";
    } catch { return "unknown"; }
  };
}
