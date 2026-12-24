import type pg from "pg";
import { postgresNotificationSubscription } from "../postgres-notifications.js";
import { securityEventScope } from "../security-events.js";

/** Whose account or organization changes can change a machine's directory. */
export type MachineScope = { machineId: string; organizationId: string | null; ownerId: string | null };
type Waiting = MachineScope & { wake: () => void };

/** Wakes a host's open question when its directory may have changed. A wake only means "read it again". */
export class RemoteMachineSignals {
  private readonly waiting = new Map<string, Waiting>();
  private readonly subscription;
  private stopped = false;

  /** `more`: further channels that name what waits here. `changed`: told of every notice, whoever waits. */
  constructor(pool: pg.Pool, more: readonly string[] = [], changed: () => void = () => {}) {
    const all = () => { changed(); for (const { wake } of [...this.waiting.values()]) wake(); };
    this.subscription = postgresNotificationSubscription(pool, {
      channels: ["zeros_remote_machine", "zeros_security_event", ...more],
      // Whatever was missed while not listening is read by every host again.
      onReady: all, onDisconnect: all,
      onNotification: ({ channel, payload }) => {
        const scope = channel === "zeros_security_event" ? securityEventScope(payload) : undefined;
        if (scope === null) return all();
        changed();
        if (!scope) return this.waiting.get(payload ?? "")?.wake();
        for (const row of [...this.waiting.values()])
          if (scope.organizations.includes(row.organizationId ?? "") || scope.people.includes(row.ownerId ?? "")) row.wake();
      },
    });
  }

  /**
   * Opens one wait for a machine. The caller reads after opening it, so nothing
   * that commits in between is missed. A newer question from the same machine
   * ends the older one.
   */
  open(scope: MachineScope) {
    this.waiting.get(scope.machineId)?.wake();
    let woken = false, resume: (() => void) | null = null;
    const row: Waiting = { ...scope, wake: () => { woken = true; resume?.(); } };
    this.waiting.set(scope.machineId, row);
    return {
      /** Until a wake, `ms` or `signal`. A wake since the last wait returns at once. */
      wait: (ms: number, signal: AbortSignal) => new Promise<void>(resolve => {
        const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resume = null; woken = false; resolve(); };
        const timer = setTimeout(done, ms);
        resume = done;
        signal.addEventListener("abort", done, { once: true });
        if (woken || signal.aborted) done();
      }),
      /** A newer question took its place, or this server is stopping: the host asks again elsewhere. */
      over: () => this.stopped || this.waiting.get(scope.machineId) !== row,
      close: () => { if (this.waiting.get(scope.machineId) === row) this.waiting.delete(scope.machineId); },
    };
  }

  start() { return this.subscription.start(); }
  stop() {
    this.stopped = true;
    for (const { wake } of [...this.waiting.values()]) wake();
    return this.subscription.stop();
  }
}
