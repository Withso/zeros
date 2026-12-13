import type { RemoteDestination } from "@zeros/protocol/remote-host";
import { remoteHostStateBlocksExecution, type RemoteHostConnectionState } from "./connection-state";
import type { RemoteCallResult, RemoteHostController, RemoteHostEventView, RemoteHostPrompt, RemoteHostSession } from "./controller";

/**
 * The Electron-main side of remote workspaces: the only place the renderer
 * reaches a host. Everything is refused unless the internal feature is on,
 * as main last heard it from the renderer's effective gate (staff role AND
 * the flag), and switching it off closes every session and drops the
 * controller. Nothing a host sends is kept here: content goes to the window
 * as it arrives and is read again from the host when needed.
 */

/** What the window may know about a paired host. No keys, no SSH details. */
export interface RemoteHostView {
  hostId: string;
  connected: boolean;
  /** The connection state as last read from evidence; null while connected or never tried. */
  state: RemoteHostConnectionState | null;
  /** The grant the host last confirmed: repositories and their capabilities, and its expiry. */
  grant: { repositories: Record<string, string[]>; expiresAt?: number };
}

export type RemoteHostsEvent =
  | { kind: "hosts"; enabled: boolean; hosts: RemoteHostView[] }
  | { kind: "event"; hostId: string; event: RemoteHostEventView }
  | { kind: "sync"; hostId: string; mode: "replayed" | "resynced"; requests: readonly RemoteHostPrompt[] };

export interface RemoteHostsServiceDeps {
  /**
   * Builds the controller the first time the gate is on. Null where this
   * build may not reach hosts: live device admission is not enabled yet, so
   * only fixtures provide one.
   */
  controller: () => RemoteHostController | null;
  /** Main → window. Only called while the gate is on and for the current controller. */
  emit: (event: RemoteHostsEvent) => void;
  now?: () => number;
}

const refuse = (reason: string): RemoteCallResult => ({ ok: false, reason });

export class RemoteHostsService {
  private enabled = false;
  private controller: RemoteHostController | null = null;
  /** Bumped by every teardown: work started under an older generation never reaches the window. */
  private generation = 0;
  /** Every session this service opened under the current generation. */
  private readonly sessions = new Set<RemoteHostSession>();

  constructor(private readonly deps: RemoteHostsServiceDeps) {}

  get active(): boolean {
    return this.enabled;
  }

  /** The renderer's effective gate. Off closes everything and forgets the controller. */
  setEnabled(enabled: boolean): { enabled: boolean } {
    if (enabled === this.enabled) return { enabled };
    if (!enabled) this.teardown();
    this.enabled = enabled;
    this.deps.emit({ kind: "hosts", enabled, hosts: enabled ? this.views() : [] });
    return { enabled };
  }

  private teardown(): void {
    this.generation += 1;
    this.controller = null;
    // Closed now, not after another connect: a quick re-enable must open fresh sessions under the new generation.
    for (const session of this.sessions) session.close();
    this.sessions.clear();
  }

  private current(): RemoteHostController | null {
    if (!this.enabled) return null;
    this.controller ??= this.deps.controller();
    return this.controller;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private views(): RemoteHostView[] {
    const controller = this.current();
    if (!controller) return [];
    return controller.paired().map(host => {
      const status = controller.status(host.hostId);
      return {
        hostId: host.hostId,
        connected: status.connected,
        state: status.connected ? null : status.reading?.state ?? null,
        grant: {
          repositories: Object.fromEntries(Object.entries(host.grant.repositories).map(([id, caps]) => [id, [...caps]])),
          ...(host.grant.expiresAt === undefined ? {} : { expiresAt: host.grant.expiresAt }),
        },
      };
    });
  }

  hosts(): { enabled: boolean; hosts: RemoteHostView[] } {
    return { enabled: this.enabled, hosts: this.enabled ? this.views() : [] };
  }

  /**
   * The session for a paired, connected and granted host, connecting it if
   * needed. Null with a reason otherwise; never anything Local or Cloud.
   */
  private async session(hostId: string): Promise<{ session: RemoteHostSession } | { refused: RemoteCallResult }> {
    const controller = this.current();
    if (!controller) return { refused: refuse(this.enabled ? "not-available" : "feature-off") };
    const host = controller.paired().find(entry => entry.hostId === hostId);
    if (!host) return { refused: refuse("not-paired") };
    if (host.grant.expiresAt !== undefined && host.grant.expiresAt <= this.now()) return { refused: refuse("expired") };
    const generation = this.generation;
    const outcome = await controller.connect(hostId, {
      onEvent: event => {
        if (this.generation === generation && this.enabled) this.deps.emit({ kind: "event", hostId, event });
      },
      onSync: sync => {
        if (this.generation === generation && this.enabled)
          this.deps.emit({ kind: "sync", hostId, mode: sync.mode, requests: sync.requests });
      },
    });
    if (this.generation !== generation || !this.enabled) {
      if (outcome.ok) outcome.session.close();
      return { refused: refuse("feature-off") };
    }
    if (!outcome.ok) {
      this.deps.emit({ kind: "hosts", enabled: true, hosts: this.views() });
      return { refused: refuse(remoteHostStateBlocksExecution(outcome.reading.state) ? outcome.reading.state : "not-connected") };
    }
    for (const known of this.sessions) if (known.closed) this.sessions.delete(known);
    this.sessions.add(outcome.session);
    return { session: outcome.session };
  }

  /** Every call names its host, and its destination must be on that host. */
  private async on(hostId: string, destination: RemoteDestination | undefined, work: (session: RemoteHostSession) => Promise<RemoteCallResult>): Promise<RemoteCallResult> {
    if (destination !== undefined && destination.hostId !== hostId) return refuse("wrong-host");
    const found = await this.session(hostId);
    if ("refused" in found) return found.refused;
    const generation = this.generation;
    const result = await work(found.session);
    // Switched off while the call was out: its answer is not delivered.
    if (this.generation !== generation || !this.enabled) return refuse("feature-off");
    return result;
  }

  async connect(hostId: string): Promise<RemoteCallResult> {
    return this.on(hostId, undefined, async () => ({ ok: true }));
  }

  async operate(hostId: string, operation: string, destination: RemoteDestination, params: unknown): Promise<RemoteCallResult> {
    return this.on(hostId, destination, session => session.operate(operation, destination, params));
  }

  async read(hostId: string, operation: string, destination: RemoteDestination | undefined, params: Record<string, unknown>): Promise<RemoteCallResult> {
    return this.on(hostId, destination, session => session.read(operation, destination, params));
  }

  async answer(hostId: string, answer: unknown, response: unknown): Promise<RemoteCallResult> {
    return this.on(hostId, undefined, session => session.answer(answer, response));
  }

  async pending(hostId: string): Promise<RemoteCallResult> {
    return this.on(hostId, undefined, session => session.pending());
  }
}
