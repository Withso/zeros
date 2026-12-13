import type { RemoteDestination } from "@zeros/protocol/remote-host";
import { remoteHostStateBlocksExecution, type RemoteHostConnectionState } from "./connection-state";
import type { RemoteCallResult, RemoteHostController, RemoteHostEventView, RemoteHostPrompt, RemoteHostSession } from "./controller";

/**
 * The Electron-main side of remote workspaces: the only place a window
 * reaches a host. Main decides who may use it. A window asks to turn it on;
 * main admits the request only from the app's own window, for the account
 * main holds, when its authorizer entitles that account. The admission
 * belongs to that one window document and account: every command and every
 * event is bound to it, and a reload, navigation, closed window, account
 * change, sign-out or gate-off ends it, stopping all connection work in
 * progress. Nothing a host sends is kept here: content goes to the window as
 * it arrives and is read again from the host when needed.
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

/** A command's sender, as main identifies it; nothing here comes from the renderer's own claims. */
export interface RemoteHostsCaller {
  /** The sender's web contents. */
  contents: number;
  /** Main's count of documents those contents loaded: a reload or navigation moves it on. */
  document: number;
  /** The top frame of the app's own window. */
  appWindow: boolean;
}

/** The one window document and account the feature is on for. */
export interface RemoteHostsOwner {
  contents: number;
  document: number;
  account: string;
}

export interface RemoteHostsAuthorizer {
  /**
   * Whether this signed-in account may use remote workspaces, from what main
   * already holds. Asked when a window turns the feature on, never per command.
   */
  entitled(account: string): boolean;
}

/** Live device admission is not approved: no account is entitled in any build. */
export const denyRemoteHosts: RemoteHostsAuthorizer = { entitled: () => false };

export interface RemoteHostsServiceDeps {
  /**
   * Builds the controller the first time the feature is on. Null where this
   * build may not reach hosts: live device admission is not enabled yet, so
   * only fixtures provide one.
   */
  controller: () => RemoteHostController | null;
  authorizer: RemoteHostsAuthorizer;
  /** The signed-in account and session main holds, as one key; null when signed out. */
  account: () => string | null;
  /** Main → the owner's window document only. */
  emit: (owner: RemoteHostsOwner, event: RemoteHostsEvent) => void;
  now?: () => number;
}

const refuse = (reason: string): RemoteCallResult => ({ ok: false, reason });

export class RemoteHostsService {
  private owner: RemoteHostsOwner | null = null;
  private controller: RemoteHostController | null = null;
  /** Moved on by every invalidation: work started under an older generation never reaches a window. */
  private generation = 0;
  /** The session each host was explicitly connected with, under the current generation. */
  private readonly sessions = new Map<string, RemoteHostSession>();

  constructor(private readonly deps: RemoteHostsServiceDeps) {}

  get active(): boolean {
    return this.owner !== null;
  }

  private owns(caller: RemoteHostsCaller): boolean {
    const owner = this.owner;
    return !!owner && caller.appWindow && caller.contents === owner.contents && caller.document === owner.document &&
      this.deps.account() === owner.account;
  }

  /** The refusal for a caller that is not the owner, or null when it is. */
  private refusal(caller: RemoteHostsCaller): RemoteCallResult | null {
    if (!this.owner) return refuse("feature-off");
    return this.owns(caller) ? null : refuse("not-authorized");
  }

  /**
   * A window asks for the feature on or off. On needs the app's window, a
   * signed-in account and the authorizer's yes; off is taken only from the
   * owner, so another window can neither take nor end its admission.
   */
  setEnabled(caller: RemoteHostsCaller, enabled: boolean): { enabled: boolean; reason?: string } {
    if (!enabled) {
      if (!this.owner) return { enabled: false };
      if (!this.owns(caller)) return { enabled: false, reason: "not-authorized" };
      this.invalidate(true);
      return { enabled: false };
    }
    if (this.owns(caller)) return { enabled: true };
    const account = this.deps.account();
    if (!caller.appWindow || account === null) return { enabled: false, reason: "not-authorized" };
    if (!this.deps.authorizer.entitled(account)) return { enabled: false, reason: "not-entitled" };
    // An older document of the app window, or an older account, is replaced, never shared.
    if (this.owner) this.invalidate(false);
    this.owner = { contents: caller.contents, document: caller.document, account };
    this.publish();
    return { enabled: true };
  }

  /** The owner's window started a new document or is gone. */
  contentsEnded(contents: number): void {
    if (this.owner?.contents === contents) this.invalidate(false);
  }

  /** Main's account or session changed, or is being signed out of. */
  accountChanged(signingOut = false): void {
    if (!this.owner) return;
    if (signingOut || this.deps.account() !== this.owner.account) this.invalidate(true);
  }

  /**
   * Ends the admission: every admission in progress and every session stop
   * now, so an immediate re-enable starts fresh under a new generation.
   * Pairings, keys, pins and uncertain-send notices are the controller's and stay.
   */
  private invalidate(tell: boolean): void {
    const owner = this.owner;
    this.generation += 1;
    this.owner = null;
    const controller = this.controller;
    this.controller = null;
    this.sessions.clear();
    controller?.shutdown();
    // Only a document that still exists is told; a reloaded or closed one gets nothing.
    if (owner && tell) this.deps.emit(owner, { kind: "hosts", enabled: false, hosts: [] });
  }

  private current(): RemoteHostController | null {
    if (!this.owner) return null;
    this.controller ??= this.deps.controller();
    return this.controller;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** Emits to the owner only while the generation the work started under is current. */
  private emitFrom(generation: number, event: RemoteHostsEvent): void {
    if (this.generation === generation && this.owner) this.deps.emit(this.owner, event);
  }

  private publish(): void {
    this.emitFrom(this.generation, { kind: "hosts", enabled: true, hosts: this.views() });
  }

  private views(): RemoteHostView[] {
    const controller = this.current();
    if (!controller) return [];
    return controller.paired().map(host => {
      const status = controller.status(host.hostId);
      const connected = status.connected && this.sessions.has(host.hostId);
      return {
        hostId: host.hostId,
        connected,
        state: connected ? null : status.reading?.state ?? null,
        grant: {
          repositories: Object.fromEntries(Object.entries(host.grant.repositories).map(([id, caps]) => [id, [...caps]])),
          ...(host.grant.expiresAt === undefined ? {} : { expiresAt: host.grant.expiresAt }),
        },
      };
    });
  }

  hosts(caller: RemoteHostsCaller): { enabled: boolean; hosts: RemoteHostView[] } {
    if (this.refusal(caller)) return { enabled: false, hosts: [] };
    return { enabled: true, hosts: this.views() };
  }

  /**
   * The only way admission starts: the owner's explicit Connect. Allowed
   * under an expired grant, so a grant the host renewed is discovered; the
   * host decides admission and the views show the grant it confirmed.
   */
  async connect(caller: RemoteHostsCaller, hostId: string): Promise<RemoteCallResult> {
    const refused = this.refusal(caller);
    if (refused) return refused;
    const controller = this.current();
    if (!controller) return refuse("not-available");
    const host = controller.paired().find(entry => entry.hostId === hostId);
    if (!host) return refuse("not-paired");
    const existing = this.sessions.get(hostId);
    if (existing && host.grant.expiresAt !== undefined && host.grant.expiresAt <= this.now()) {
      // Admitted under a grant that has lapsed: only a fresh admission can show whether the host renewed it.
      this.sessions.delete(hostId);
      existing.close();
    }
    const generation = this.generation;
    const outcome = await controller.connect(hostId, {
      onEvent: event => this.emitFrom(generation, { kind: "event", hostId, event }),
      onSync: sync => this.emitFrom(generation, { kind: "sync", hostId, mode: sync.mode, requests: sync.requests }),
    });
    if (this.generation !== generation || !this.owns(caller)) {
      if (outcome.ok) outcome.session.close();
      return refuse("feature-off");
    }
    if (!outcome.ok) {
      this.publish();
      return refuse(remoteHostStateBlocksExecution(outcome.reading.state) ? outcome.reading.state : "not-connected");
    }
    const { session } = outcome;
    if (this.sessions.get(hostId) !== session) {
      this.sessions.set(hostId, session);
      void session.ended.then(() => {
        // Only this generation's current session for the host is removed, and the window hears the state it ended in.
        if (this.generation !== generation || this.sessions.get(hostId) !== session) return;
        this.sessions.delete(hostId);
        this.publish();
      });
    }
    this.publish();
    return { ok: true };
  }

  /**
   * Runs work on the host's explicitly connected session. Never connects:
   * without a live session the call is refused, and its answer is delivered
   * only if the admission it started under still stands.
   */
  private async on(
    caller: RemoteHostsCaller, hostId: string, destination: RemoteDestination | undefined,
    work: (session: RemoteHostSession) => Promise<RemoteCallResult>,
  ): Promise<RemoteCallResult> {
    const refused = this.refusal(caller);
    if (refused) return refused;
    if (destination !== undefined && destination.hostId !== hostId) return refuse("wrong-host");
    const controller = this.current();
    if (!controller) return refuse("not-available");
    const host = controller.paired().find(entry => entry.hostId === hostId);
    if (!host) return refuse("not-paired");
    if (host.grant.expiresAt !== undefined && host.grant.expiresAt <= this.now()) return refuse("expired");
    const session = this.sessions.get(hostId);
    if (!session || session.closed) return refuse("not-connected");
    const generation = this.generation;
    const result = await work(session);
    if (this.generation !== generation || !this.owns(caller)) return refuse("feature-off");
    return result;
  }

  async operate(caller: RemoteHostsCaller, hostId: string, operation: string, destination: RemoteDestination, params: unknown): Promise<RemoteCallResult> {
    return this.on(caller, hostId, destination, session => session.operate(operation, destination, params));
  }

  async read(
    caller: RemoteHostsCaller, hostId: string, operation: string, destination: RemoteDestination | undefined, params: Record<string, unknown>,
  ): Promise<RemoteCallResult> {
    return this.on(caller, hostId, destination, session => session.read(operation, destination, params));
  }

  async answer(caller: RemoteHostsCaller, hostId: string, answer: { destination: { hostId: string } }, response: unknown): Promise<RemoteCallResult> {
    if (answer.destination.hostId !== hostId) return this.refusal(caller) ?? refuse("wrong-host");
    return this.on(caller, hostId, undefined, session => session.answer(answer, response));
  }

  async pending(caller: RemoteHostsCaller, hostId: string): Promise<RemoteCallResult> {
    return this.on(caller, hostId, undefined, session => session.pending());
  }
}
