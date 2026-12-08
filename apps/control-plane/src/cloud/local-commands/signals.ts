import type pg from "pg";
import { DELIVERY_PROOF_INTERVAL_MS, postgresNotificationSubscription, type DeliveryProof, type PostgresNotificationSubscription } from "../../postgres-notifications.js";
import { CloudV2PromptSignals } from "../prompt-signals.js";
import { HttpError } from "../../authz.js";
import type { LocalDeviceBinding } from "./contract.js";
import type { NotificationHint } from "../notify-user/store.js";
import { LocalCommandTerminalDiagnostics } from "./diagnostics.js";
import { SIGN_IN_HINT_CHANNEL } from "../../sign-in-verdicts.js";
import { securityEventScope } from "../../security-events.js";

const uuid = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f-]{36}$/.test(value);
export const deviceSignal = (userId: string, deviceId: string) => `device:${userId}:${deviceId}`;
export const requestSignal = (workspaceId: string, requestId: string) => `request:${workspaceId}:${requestId}`;
/** With deliveryProof, a proof transition wakes every stream at once on every replica: spread those rereads. */
const PROOF_WAKE_SPREAD_MS = 5_000;

/** This adds a channel to the existing LISTEN session, not a connection per
 * Mac. Hints only wake readers; the durable row still owns every decision. */
export class CloudLocalCommandSignals {
  private readonly signals = new CloudV2PromptSignals();
  private readonly changes = new Set<() => void>();
  private readonly sessionChanges = new Set<() => void>();
  private readonly deviceListeners = new Map<string, Set<() => void>>();
  private readonly notificationListeners = new Map<string,Set<{ binding: LocalDeviceBinding; notify: (hint: NotificationHint) => void }>>();
  private readonly listener: PostgresNotificationSubscription;
  private readonly diagnostics: LocalCommandTerminalDiagnostics;
  private readonly spreadMs: number;
  /** `signIn` (device pushes): a stream no longer rereads its session authority every minute, so a change to it
   * (zeros_sign_in, 0293: the account, its identities, a session) wakes that person's streams. `deliveryProof` (device
   * pushes, event-scheduled maintenance) makes delivering() mean this session is heard; losing or regaining proof wakes every stream. */
  /** `securityScopes` (SECURITY_EVENT_SCOPED_WAKES): a security event that names only a person skips other people's
   * device streams and wakes every other wait, so a key kind added later still wakes. One that names an organization
   * still wakes everything, since a device stream does not know its person's organizations. */
  constructor(pool: pg.Pool, options: { signIn?: boolean; securityScopes?: boolean; deliveryProof?: DeliveryProof } = {}) {
    this.diagnostics = new LocalCommandTerminalDiagnostics(pool);
    this.spreadMs = options.deliveryProof ? Math.min(PROOF_WAKE_SPREAD_MS, options.deliveryProof.intervalMs ?? DELIVERY_PROOF_INTERVAL_MS) : 0;
    this.listener = postgresNotificationSubscription(pool, {
      channels: ["zeros_local_commands", "zeros_security_event", ...(options.signIn ? [SIGN_IN_HINT_CHANNEL] : [])],
      ...(options.deliveryProof ? { deliveryProof: options.deliveryProof } : {}),
      onReady: () => {
        for (const listeners of this.deviceListeners.values()) for (const notify of listeners) this.spread(notify);
        this.wakeStreams(); for (const notify of this.changes) notify();
        for (const changed of this.sessionChanges) changed();
      }, onDisconnect: () => { this.wakeStreams(); for (const changed of this.sessionChanges) changed(); },
      onNotification: notification => {
        if (notification.channel === SIGN_IN_HINT_CHANNEL) {
          const person = notification.payload?.startsWith("u:") ? notification.payload.slice(2) : "";
          if (uuid(person)) this.signals.wakePrefix(`device:${person}:`); else this.signals.wakeAll();
          return;
        }
        for (const notify of this.changes) notify();
        if (notification.channel === "zeros_security_event") {
          const scope = options.securityScopes ? securityEventScope(notification.payload) : null;
          if (scope && !scope.organizations.length) {
            const people = new Set(scope.people);
            this.signals.wakeWhere(id => !id.startsWith("device:") || people.has(id.slice(7, id.indexOf(":", 7))));
          } else this.signals.wakeAll();
          return;
        }
        try {
          const value: unknown = JSON.parse(notification.payload ?? "");
          if (!value || typeof value !== "object") return;
          if ("notificationId" in value) {
            if (!("userId" in value && "deviceId" in value && "workspaceId" in value && "registrationId" in value && "instanceId" in value
              && uuid(value.userId) && uuid(value.deviceId) && uuid(value.workspaceId) && uuid(value.notificationId) && uuid(value.registrationId) && uuid(value.instanceId))) return;
            const key = deviceSignal(value.userId,value.deviceId);
            for (const listener of this.notificationListeners.get(key) ?? []) {
              if (listener.binding.registrationId === value.registrationId && listener.binding.instanceId === value.instanceId) {
                listener.notify({ workspaceId: value.workspaceId,notificationId: value.notificationId }); this.signals.wake(key);
              }
            }
            return;
          }
          if ("userId" in value && "deviceId" in value && uuid(value.userId) && uuid(value.deviceId)) {
            const key = deviceSignal(value.userId, value.deviceId);
            for (const notify of this.deviceListeners.get(key) ?? []) notify();
            this.signals.wake(key);
          }
          if ("workspaceId" in value && "requestId" in value && uuid(value.workspaceId) && uuid(value.requestId)) {
            this.signals.wake(requestSignal(value.workspaceId, value.requestId));
            this.diagnostics.changed(value.workspaceId, value.requestId);
          }
        } catch { /* A malformed hint cannot authorize delivery or execution. */ }
      },
    });
  }
  start() { return this.listener.start(); }
  private spread(wake: () => void) {
    if (!this.spreadMs) return wake();
    setTimeout(wake, Math.random() * this.spreadMs).unref();
  }
  private wakeStreams() {
    if (!this.spreadMs) return this.signals.wakeAll();
    for (const key of this.signals.keys()) this.spread(() => this.signals.wake(key, false));
  }
  subscribe(notify: () => void) { this.changes.add(notify); return () => { this.changes.delete(notify); }; }
  /** The LISTEN session was proven or lost (event scheduling: see delivering()). */
  sessionChanged(changed: () => void) { this.sessionChanges.add(changed); return () => { this.sessionChanges.delete(changed); }; }
  deviceChanges(userId: string, deviceId: string, notify: () => void) {
    const key = deviceSignal(userId, deviceId), listeners = this.deviceListeners.get(key) ?? new Set();
    listeners.add(notify); this.deviceListeners.set(key, listeners);
    return () => { listeners.delete(notify); if (!listeners.size) this.deviceListeners.delete(key); };
  }
  notifications(userId: string, binding: LocalDeviceBinding, notify: (hint: NotificationHint) => void) {
    const key = deviceSignal(userId,binding.deviceId), listeners = this.notificationListeners.get(key) ?? new Set();
    const listener = { binding,notify }; listeners.add(listener); this.notificationListeners.set(key,listeners);
    return () => { listeners.delete(listener); if (!listeners.size) this.notificationListeners.delete(key); };
  }
  /** The LISTEN session is up: a stream ends when it is not. */
  healthy() { return this.listener.listening(); }
  /** Up and, with deliveryProof, heard within two beats: only then may a stream wait for hints instead of reading. */
  delivering() { return this.listener.healthy(); }
  wait(key: string, milliseconds: number, signal: AbortSignal) {
    try { return this.signals.wait(key, milliseconds, signal); }
    catch (error) {
      if (error instanceof HttpError && error.status === 429) throw new HttpError(429,"local_commands_limited","Too many local command channels or waits");
      throw error;
    }
  }
  async close() { this.signals.wakeAll(); await this.listener.stop(); await this.diagnostics.close(); }
}
