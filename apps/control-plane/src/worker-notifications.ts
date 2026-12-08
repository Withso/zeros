import type pg from "pg";
import { postgresNotificationSubscription, type DeliveryProof } from "./postgres-notifications.js";
import type { WorkerWakeSource } from "./worker-scheduler.js";

const channels = {
  workos: "zeros_account_maintenance_work",
  security: "zeros_security_publication_work",
} as const;
export type WorkerNotificationHandlers = Partial<Record<keyof typeof channels, () => void>>;

/** Hints share the process's dedicated LISTEN session. Notifications contain
 * no identity or authority: workers re-read and claim through their normal
 * fenced transactions, including after every listener reconnect. `wakes`
 * (event scheduling) reports this session's health and hears every change;
 * with `deliveryProof`, healthy means heard, so a deaf session that stays up
 * returns every worker to its minute fallback within the 30 s proof window. */
export function startWorkerNotifications(
  pool: pg.Pool, workers: WorkerNotificationHandlers, logger: Pick<Console, "warn"> = console, wakes?: WorkerWakeSource,
  deliveryProof?: DeliveryProof,
): () => Promise<void> {
  const subscriptions = Object.entries(channels).flatMap(([key, channel]) => {
    const wake = workers[key as keyof typeof channels];
    return wake ? [{ channel, wake }] : [];
  });
  if (!subscriptions.length) return async () => {};
  const listener = postgresNotificationSubscription(pool, {
    channels: subscriptions.map(entry => entry.channel),
    ...(wakes && deliveryProof ? { deliveryProof } : {}),
    onNotification: notice => {
      if (notice.payload === "") subscriptions.find(entry => entry.channel === notice.channel)?.wake();
    },
    onReady: () => { for (const entry of subscriptions) entry.wake(); wakes?.changed(); },
    onDisconnect: () => wakes?.changed(),
    onUnavailable: () => logger.warn("[control-plane] worker notifications unavailable; polling remains enabled"),
  });
  wakes?.attach(listener);
  void listener.start().catch(() => {});
  return () => listener.stop();
}
