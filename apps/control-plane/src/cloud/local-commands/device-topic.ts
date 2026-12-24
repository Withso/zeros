import { HttpError } from "../../authz.js";
import type { AccountStreamTopicRequest } from "../account-stream-contract.js";
import type { AccountStreamTopic } from "../account-stream.js";
import { DEVICE_MAY_HAVE_RUN_FEATURE, DEVICE_SOCKET_LIVENESS_FEATURE, LocalDeviceBindingSchema } from "./contract.js";
import { DEVICE_HELD_HEARTBEAT_MS } from "./devices.js";
import { DeviceTopicGate, deviceRetryMs, sleep, transientDeviceFailure } from "./device-gate.js";
import { endDeviceStream, openDeviceStream, runDeviceStream, stoppedReason, type DeviceStreamStop } from "./device-stream.js";
import type { CloudLocalDeviceRoutes } from "./routes.js";

type DeviceRequest = Extract<AccountStreamTopicRequest, { topic: "device" }>;

/**
 * topics-v1's device topic (CLOUD_V2_DEVICE_TOPIC): the device events route's stream on the account-stream socket,
 * opened, held and closed as the route opens, holds and closes it, with the same events. It has no token end of its
 * own: the socket ends at its token's unless reauthenticated, and `user` follows the socket's latest verification.
 * A socket ended for its token (4002, 4004) or drained for a deploy hands the stream's row to the Mac's reopen as the
 * route does at its own token's end. An open the device or session refuses ends `revoked`, so the Mac asks the route
 * once and learns which. A stream the process lease does not hold (an older Mac without device-liveness-v1) is not
 * served. Its database work goes through the replica's gate, and a failure that may pass is retried rather than ending
 * the topic.
 */
/** The desktop waits 10 s for a subscribe's answer: an open still failing past this ends `signals_unhealthy`, after which
 * it subscribes again (`unavailable` would send it to the route for the session). It bounds the gate's wait too. */
const OPEN_DEADLINE_MS = 6_000;
/** After ready, reads failing this long end the topic `signals_unhealthy`, and the Mac subscribes again. */
const READ_RETRY_LIMIT_MS = 60_000;
const STOPS: ReadonlySet<unknown> = new Set<DeviceStreamStop>(["token_end", "revoked", "deploy_drain", "missed_pong"]);
/** The socket's stop, carried as its sink signal's abort reason; anything else is the client's close. */
const stopOf = (reason: unknown) => STOPS.has(reason) ? reason as DeviceStreamStop : undefined;

/**
 * `heartbeat` (CLOUD_V2_DEVICE_TOPIC_HEARTBEAT): the socket's ping proves the Mac live, so the topic offers
 * device-socket-liveness-v1 and its Mac stops the heartbeat POST, which under the lease only read presence. The
 * stream's safety read, its one path to the inputs no hint covers (a connection's 12-hour window, Hold and entitlement
 * clocks), runs every DEVICE_HELD_HEARTBEAT_MS instead of 10 minutes: such a change reaches the Mac within 30 minutes.
 */
export function createDeviceTopic(deps: CloudLocalDeviceRoutes, options: { gate?: DeviceTopicGate; now?: () => number; random?: () => number;
  heartbeat?: boolean } = {}): AccountStreamTopic<DeviceRequest> {
  // One per replica: every socket's device stream shares its slots.
  const gate = options.gate ?? new DeviceTopicGate(), now = options.now ?? Date.now, random = options.random ?? Math.random;
  return {
    async open(request, sink) {
      const parsed = LocalDeviceBindingSchema.safeParse(request.device);
      if (!parsed.success) return { ended: "unavailable" };
      const identity = parsed.data, deadline = now() + OPEN_DEADLINE_MS;
      // Ended by the deadline, or by the socket (closed, or the topic unsubscribed) before the open answers: no row is
      // written after it, as a late write would take the row from the Mac's newer stream.
      const opening = new AbortController(), abort = () => opening.abort();
      const timer = setTimeout(abort, OPEN_DEADLINE_MS);
      sink.signal?.addEventListener("abort", abort, { once: true });
      if (sink.signal?.aborted) abort();
      let opened: Awaited<ReturnType<typeof openDeviceStream>> | undefined;
      try {
        for (let attempt = 1; !opened; attempt++) {
          try { opened = await gate.run(() => openDeviceStream(deps, sink.user(), identity, { signal: opening.signal, requireLease: true }), opening.signal); }
          catch (error) {
            if (opening.signal.aborted) return { ended: "signals_unhealthy" };
            if (!transientDeviceFailure(error)) return { ended: error instanceof HttpError && [401, 404, 409].includes(error.status) ? "revoked" : "unavailable" };
            const delay = deviceRetryMs(attempt, random);
            if (now() + delay > deadline) return { ended: "signals_unhealthy" };
            try { await sleep(delay, opening.signal); } catch { return { ended: "signals_unhealthy" }; }
          }
        }
      } finally { clearTimeout(timer); sink.signal?.removeEventListener("abort", abort); }
      const stream = opened;
      // The socket stopped the topic while its row was being written: the stop its socket gave applies here.
      if (sink.signal?.aborted) {
        const stop = stopOf(sink.signal.reason);
        await endDeviceStream(deps, stream, stoppedReason(stop), stop === "revoked", sink.user(), work => gate.run(work));
        return { ended: "unavailable" };
      }
      // Only a stream this process's lease holds: nothing else keeps it online or reachable past its first token's end,
      // which the topic never reopens at. A Mac without a liveness stream, or a replica without a lease, uses the route;
      // a row the lease did not take (it lapsed by the database's clock) may be taken at the next subscribe.
      if (!stream.held) {
        if (stream.initial.streamId) await gate.run(() => stream.close(stream.initial.streamId!)).catch(() => undefined);
        return { ended: stream.initial.streamId && deps.presenceLease ? "signals_unhealthy" : "unavailable" };
      }
      const controller = new AbortController();
      let ending: DeviceStreamStop | undefined, started = false, outcome: string | undefined, gaveUp = false, failingSince = 0;
      let answer!: (ready: Record<string, unknown> | undefined) => void;
      const ready = new Promise<Record<string, unknown> | undefined>(resolve => { answer = resolve; });
      // Stopped by its socket before the first read answers: the stream ends as `stop` would end it.
      sink.signal?.addEventListener("abort", () => { ending = stopOf(sink.signal!.reason); controller.abort(); }, { once: true });
      // The first read waits for the gate no longer than the open's deadline either.
      const firstRead = setTimeout(() => { if (!started) { gaveUp = true; controller.abort(); answer(undefined); } }, Math.max(0, deadline - now()));
      const choices = { notifyTurnKey: request.options?.notifyTurnKey === true, syncWanted: request.options?.syncWanted === true,
        syncHints: request.options?.syncHints === true, heldHeartbeat: request.options?.heldHeartbeat === true };
      void runDeviceStream(deps, stream, { user: sink.user, identity, options: choices, tokenEnd: Number.POSITIVE_INFINITY, signal: controller.signal,
        tokenEndNow: () => (sink.user().authentication.tokenExpiresAt ?? Number.POSITIVE_INFINITY) * 1000,
        aborted: () => controller.signal.aborted, abortedAs: () => ending,
        ...(options.heartbeat ? { safetyMs: DEVICE_HELD_HEARTBEAT_MS } : {}),
        gate: (work, how) => gate.run(work, how?.closing ? undefined : controller.signal, how?.priority === true, how?.urgent),
        retry: (error, attempt, isReady) => {
          if (!transientDeviceFailure(error)) return undefined;
          if (attempt === 1) failingSince = now();
          const delay = deviceRetryMs(attempt, random);
          if (isReady ? now() - failingSince > READ_RETRY_LIMIT_MS : now() + delay > deadline) { gaveUp = true; return undefined; }
          return delay;
        },
        write: async (event, data) => {
          const value = JSON.parse(data) as unknown;
          if (event === "ready" && !started) {
            // A read that finishes after its socket stopped the topic answers nothing: the open ends instead.
            if (!controller.signal.aborted) { started = true; answer(value as Record<string, unknown>); }
            return;
          }
          sink.message(event, value);
        } }).then(reason => {
        outcome = reason; answer(undefined);
        if (!started || controller.signal.aborted) return;
        // `token_end`: a refusal at the socket's token end, which the socket's own close follows.
        sink.end(reason.startsWith("revoked:") ? "revoked" : reason === "signals_unhealthy" || reason === "token_end" || gaveUp ? "signals_unhealthy" : "unavailable");
      }, () => { answer(undefined); if (started && !controller.signal.aborted) sink.end("unavailable"); });
      const first = await ready;
      clearTimeout(firstRead);
      if (!first) { controller.abort(); return { ended: outcome?.startsWith("revoked:") ? "revoked" : gaveUp ? "signals_unhealthy" : "unavailable" }; }
      const features = [...(options.heartbeat ? [DEVICE_SOCKET_LIVENESS_FEATURE] : []), ...(deps.requests?.machineTargets ? [DEVICE_MAY_HAVE_RUN_FEATURE] : [])];
      return { ready: first, ...(features.length ? { features } : {}),
        stop: reason => { ending = reason; controller.abort(); } };
    },
  };
}
