import { CloudWorkerScheduler, WorkerWakeSource } from "../../worker-scheduler.js";
import type { CloudLocalCommands } from "./requests.js";
import type { CloudLocalCommandSignals } from "./signals.js";
import { NOTIFICATION_DUE_AT, type CloudNotifyUser } from "../notify-user/store.js";
import { DEVICE_PAIRING_ERASE_AT, type CloudDevicePairings } from "./pairings.js";

/** eventScheduling (WORKER_EVENT_SCHEDULING): while the signals' LISTEN session is proven, the deadline read at rest
 * runs every 10 minutes. Every request write notifies (0230). A notification's deadline is 10 minutes after it is
 * written, never sooner than that read, so one written without a hint (no live device) is still found in time. */
export function startLocalCommandMaintenance(requests: CloudLocalCommands, signals: CloudLocalCommandSignals,
  logger: Pick<Console,"error"> = console, notifications?: CloudNotifyUser, eventScheduling = false, pairings?: CloudDevicePairings): () => Promise<void> {
  const wakes = eventScheduling ? new WorkerWakeSource() : undefined;
  // Silence is trusted only while the session is proven to hear (deliveryProof), not merely connected.
  wakes?.attach({ healthy: () => signals.delivering() });
  const unwatch = wakes ? signals.sessionChanged(() => wakes.changed()) : () => {};
  const scheduler = new CloudWorkerScheduler(60_000, async () => {
    for (let batch = 0; batch < 4; batch++) if (await requests.sweep() < 128) break;
    if (notifications) for (let batch = 0; batch < 4; batch++) if (await notifications.sweep() < 128) break;
    if (pairings) for (let batch = 0; batch < 4; batch++) if (await pairings.sweep() < 128) break;
  }, () => logger.error("[local-commands] maintenance_unavailable"),
  () => requests.nextDue([...(notifications ? [NOTIFICATION_DUE_AT] : []), ...(pairings ? [DEVICE_PAIRING_ERASE_AT] : [])]), { readBeforeRun: true, ...(wakes ? { wakes } : {}) });
  const unsubscribe = signals.subscribe(() => scheduler.notify());
  void signals.start().catch(() => logger.error("[local-commands] notifications_unavailable"));
  scheduler.start();
  return async () => { unsubscribe(); unwatch(); await scheduler.stop(); };
}
