import { DEVICE_MAY_HAVE_RUN_FEATURE, DEVICE_SOCKET_LIVENESS_FEATURE, LocalCommandEventSchemas, type LocalCommandDevice } from "@zeros/protocol/local-commands";
import type { AccountStreamTopicFallback, AccountStreamTopicHandler } from "../cloud-account-stream/topics";
import type { DeviceEvent } from "./control";

type EventName = keyof typeof LocalCommandEventSchemas;
/** A topic that ends on an open socket this often within the window sends this session's device events to the route. */
const ENDS_ALLOWED = 3, ENDS_WINDOW_MS = 10 * 60_000;
/** After the topic fell back before its first ready, connections use the route this long before asking again. A
 * subscribe left unanswered (a 10 s wait the Mac's commands, whose delivery deadline is 10 s, cannot afford) escalates
 * it each time in a row. */
export const DEVICE_TOPIC_COOL_OFFS_MS = [5 * 60_000, 15 * 60_000, 60 * 60_000] as const;
/** Fallbacks that keep this session on the route: the server cannot carry the topic, or it keeps ending. A topic not
 * ready (no ready socket, no answer, an end before ready) uses the route for DEVICE_TOPIC_COOL_OFFS_MS; others (revoked,
 * stopped) for one connection, then ask for the topic again. */
const STICKY: ReadonlySet<AccountStreamTopicFallback> = new Set(["not_offered", "not_served", "ended_repeatedly"]);

/**
 * topics-v1: the device's events from the account-stream socket's device topic where it is carried, else from the
 * route (`/v1/cloud-v2/devices/:id/events`), as the same events. One topic subscription per call, ended with it, so the
 * channel loop's reconnect, watchdog and backoff apply unchanged. A server that cannot carry the topic, or a topic that
 * keeps ending, keeps this session on the route until the next sign-in or app start; any other fallback (a busy or
 * restarting replica, no stream offered yet, a revocation) uses the route for one connection.
 */
export function deviceTopicEvents(deps: {
  topic(name: "device", handler: AccountStreamTopicHandler, options: { routeFirst: true }): { close(): void };
  route(device: LocalCommandDevice, signal: AbortSignal): AsyncIterable<DeviceEvent>;
  /** The signed-in account and session, or null. */
  session(): string | null;
  now?: () => number;
  log(line: string): void;
}): (device: LocalCommandDevice, signal: AbortSignal) => AsyncGenerator<DeviceEvent> {
  let routeFor: string | null = null, ends: number[] = [], routeOnce = false, routeUntil = 0, unanswered = 0;
  const now = () => deps.now?.() ?? Date.now();
  return async function* events(device, signal) {
    const session = deps.session();
    // A revocation after ready: its revoked event, where the server sent one, was delivered, and the route says the rest.
    const once = routeOnce; routeOnce = false;
    if (session !== routeFor && !once && now() >= routeUntil) {
      const topic = new Delivery();
      // Declared first: a fallback may be called during `topic()` itself, on a socket known not to offer topics.
      const fellBack = (reason: AccountStreamTopicFallback) => {
        if (routeFor === session) return;
        routeFor = session; ends = [];
        deps.log(`device events from the route reason=${reason}`);
      };
      // Until the topic's first ready, any wait but the subscribe's answer, or any failure, is the route at once: it
      // would hold this connection's commands.
      const handle = deps.topic("device", {
        request: () => ({ topic: "device", device: { deviceId: device.deviceId, registrationId: device.registrationId, instanceId: device.instanceId },
          options: { syncWanted: true, syncHints: true, heldHeartbeat: true, notifyTurnKey: true } }),
        subscribed: (ready, features) => {
          unanswered = 0;
          const parsed = parse("ready", ready);
          topic.push(parsed ? { ...parsed, ...(features?.includes(DEVICE_SOCKET_LIVENESS_FEATURE) ? { socketLiveness: true } : {}),
            ...(features?.includes(DEVICE_MAY_HAVE_RUN_FEATURE) ? { mayHaveRun: true } : {}) } : { end: true });
        },
        message: (event, data) => { const parsed = parse(event, data); if (parsed) topic.push(parsed); },
        // Before ready nothing was delivered: the topic subscribes again or falls back by itself, and a revocation is
        // reported as this interrupt and then its fallback.
        interrupted: reason => {
          if (reason === "ended") ends = [...ends.filter(at => now() - at < ENDS_WINDOW_MS), now()];
          if (ends.length >= ENDS_ALLOWED) fellBack("ended_repeatedly");
          if (topic.started) topic.push({ end: true });
        },
        // A revocation before ready asks the route now, which says what changed; after ready the interrupt has ended
        // this connection, so the next one asks it.
        fallback: reason => {
          if (STICKY.has(reason)) fellBack(reason);
          if (reason === "subscribe") routeUntil = now() + DEVICE_TOPIC_COOL_OFFS_MS[Math.min(unanswered++, DEVICE_TOPIC_COOL_OFFS_MS.length - 1)]!;
          else if (reason === "socket" || reason === "unready") routeUntil = now() + DEVICE_TOPIC_COOL_OFFS_MS[0];
          if (reason === "revoked" && topic.started) routeOnce = true;
          topic.push({ route: true });
        },
      }, { routeFirst: true });
      let useRoute = false;
      try {
        for await (const item of topic.items(signal)) {
          if ("route" in item) { useRoute = item.route; break; }
          if ("end" in item) break;
          yield item;
        }
      } finally { handle.close(); }
      if (!useRoute) return;
    }
    yield* deps.route(device, signal);
  };
}

function parse(event: string, data: unknown): DeviceEvent | undefined {
  if (!(event in LocalCommandEventSchemas)) return undefined;
  const parsed = LocalCommandEventSchemas[event as EventName].safeParse(data);
  return parsed.success ? { event, data: parsed.data } as DeviceEvent : undefined;
}

type Item = DeviceEvent | { end: true } | { route: boolean };
/** The topic's events in order, until it ends or falls back; nothing is read before `ready`. */
class Delivery {
  started = false;
  private readonly queue: Item[] = [];
  private wake: (() => void) | null = null;
  push(item: Item): void {
    if ("event" in item) {
      if (!this.started && item.event !== "ready") return;
      this.started = true;
    }
    this.queue.push(item); this.wake?.();
  }
  async *items(signal: AbortSignal): AsyncGenerator<Item> {
    const aborted = () => this.wake?.();
    signal.addEventListener("abort", aborted, { once: true });
    try {
      for (;;) {
        if (signal.aborted) return;
        const item = this.queue.shift();
        if (item) { yield item; continue; }
        await new Promise<void>(resolve => { this.wake = resolve; });
        this.wake = null;
      }
    } finally { signal.removeEventListener("abort", aborted); }
  }
}
