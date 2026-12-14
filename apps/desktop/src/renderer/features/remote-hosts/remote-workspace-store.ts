import type { RemoteDestination } from "@zeros/protocol/remote-host";
import type { RemoteHostBridge, RemoteHostsMessage, RemoteHostView, RemoteUncertainSend } from "../../platform/bridge/remote-host-bridge";
import { applyRemoteStream, type RemoteHostContent } from "./remote-host-stream";
import { RESENDABLE_OPERATION, remoteUncertainCard, uncertainSendConcerns, type RemoteUncertainCard } from "./remote-uncertain-sends";

/**
 * The window's in-memory view of each connected host for one gate-on period:
 * its content from the host's stream, and its uncertain sends from main. A
 * missed stream message asks main for a resync, once at a time per host. A
 * report that the feature is off, or this store closing (the gate went off,
 * the account changed, the document is going), drops everything, and nothing
 * that lands afterwards is applied. A host main no longer lists loses its
 * content; one that only disconnected keeps it, so the next connection's
 * replay can continue it.
 *
 * Access that ended is not a disconnection: a host whose access was revoked,
 * expired (also with no further report, when its expiry passes), whose SSH or
 * device key changed, or whose permissions narrowed loses its content and the
 * requests kept for it at once. Stream messages of a connection made before
 * that, and answers to calls started before it, are never applied; only a new
 * connection, after main reports the host usable again, brings content back.
 *
 * Main may stream a host's first sync before this window has its host list:
 * those messages wait, a bounded few, for the next list, and are applied only
 * if it lists the host. A host forgotten since gets nothing until listed again.
 *
 * The original request of each prompt sent through this store is kept in
 * memory, keyed by its operation id, only so "Send prompt as new" can send the
 * same text again under a new id after an outcome-unknown result. Nothing else
 * is kept or ever sent under a new id: a workspace or chat creation never is.
 * It is never persisted, and it goes when the send settles, is dismissed,
 * access to its host ends or the store closes.
 */

type StreamMessage = Extract<RemoteHostsMessage, { kind: "event" | "sync" }>;

/** Messages held per host while main has not listed it yet; past this, they are dropped and the gap is resynced. */
const EARLY_LIMIT = 1_024;

type CallResult = { ok: boolean; reason?: string; result?: unknown; operationId?: string };

export type RemoteWorkspaceBridge = Pick<RemoteHostBridge, "resync" | "uncertain" | "checkStatus" | "retry" | "dismiss" | "operate">;

export interface RemoteWorkspaceSnapshot {
  content: Readonly<Record<string, RemoteHostContent>>;
  uncertain: Readonly<Record<string, readonly RemoteUncertainSend[]>>;
  /** Notices main could not read, per host: shown, never silently dropped. */
  unreadable: Readonly<Record<string, number>>;
  /** Hosts with a resync asked for and not answered yet. */
  resyncing: readonly string[];
}

export const EMPTY_REMOTE_WORKSPACE_SNAPSHOT: RemoteWorkspaceSnapshot = { content: {}, uncertain: {}, unreadable: {}, resyncing: [] };

interface Original {
  hostId: string;
  destination: RemoteDestination;
  operation: string;
  params: Record<string, unknown>;
}

/** Results whose outcome is not known: the send stays listed in main and is followed up from there. */
const UNSETTLED = new Set(["uncertain", "outcome-unknown", "unknown", "may-have-run"]);

/** States in which the host's content may no longer be shown: access ended or can't be verified. */
const ACCESS_ENDED = new Set([
  "not-set-up", "verify-ssh-key", "ssh-key-changed", "device-key-changed", "access-revoked", "access-expired", "permissions-changed",
]);

export interface RemoteWorkspaceStoreOptions {
  now?: () => number;
  /** Schedules the check that ends access when a grant's expiry passes; returns a cancel. */
  schedule?: (at: number, run: () => void) => () => void;
}

const defaultSchedule = (at: number, run: () => void): (() => void) => {
  // setTimeout's limit is about 24.8 days; a later expiry is checked again at the limit.
  const handle = setTimeout(run, Math.min(Math.max(0, at - Date.now()), 2_147_483_647));
  return () => clearTimeout(handle);
};

/** Whether every capability of `before` is still in `after`: anything taken away narrows access. */
function narrowed(before: RemoteHostView["grant"], after: RemoteHostView["grant"]): boolean {
  for (const [repository, capabilities] of Object.entries(before.repositories)) {
    const now = new Set(after.repositories[repository] ?? []);
    if (capabilities.some(capability => !now.has(capability))) return true;
  }
  return false;
}

export class RemoteWorkspaceStore {
  private snapshot: RemoteWorkspaceSnapshot = EMPTY_REMOTE_WORKSPACE_SNAPSHOT;
  private readonly listeners = new Set<() => void>();
  private readonly originals = new Map<string, Original>();
  /** Moved on whenever everything is dropped: work started before that hands nothing back. */
  private epoch = 0;
  private closed = false;
  /** The hosts main lists now, with the access their content was received under. */
  private readonly listed = new Map<string, RemoteHostView>();
  /** Per host, moved on whenever its access ended: calls started before that hand nothing back. */
  private readonly access = new Map<string, number>();
  /** Per host, the streams of connections made before its access ended: never applied again. */
  private readonly retired = new Map<string, Set<string>>();
  private readonly now: () => number;
  private readonly schedule: (at: number, run: () => void) => () => void;
  private cancelExpiry: (() => void) | null = null;
  /** Stream messages for hosts not listed yet, held for the next host list. */
  private readonly early = new Map<string, StreamMessage[]>();
  /** Hosts forgotten since they were listed: nothing of theirs is held until they are listed again. */
  private readonly forgotten = new Set<string>();

  constructor(private readonly bridge: RemoteWorkspaceBridge, options: RemoteWorkspaceStoreOptions = {}) {
    this.now = options.now ?? Date.now;
    this.schedule = options.schedule ?? defaultSchedule;
  }

  getSnapshot = (): RemoteWorkspaceSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private set(next: RemoteWorkspaceSnapshot): void {
    if (next === this.snapshot) return;
    this.snapshot = next;
    for (const listener of [...this.listeners]) listener();
  }

  private drop(): void {
    this.epoch += 1;
    this.originals.clear();
    this.listed.clear();
    this.retired.clear();
    this.early.clear();
    this.forgotten.clear();
    this.cancelExpiry?.();
    this.cancelExpiry = null;
    this.set(EMPTY_REMOTE_WORKSPACE_SNAPSHOT);
  }

  /** This gate-on period ended: everything goes, and nothing later is applied. */
  close(): void {
    this.closed = true;
    this.drop();
  }

  private accessOf(hostId: string): number {
    return this.access.get(hostId) ?? 0;
  }

  /** The host's access ended: its content and kept requests go now, and nothing of before is applied later. */
  private endAccess(hostId: string): void {
    this.access.set(hostId, this.accessOf(hostId) + 1);
    const stream = this.snapshot.content[hostId]?.stream;
    if (stream) this.retired.set(hostId, new Set([...(this.retired.get(hostId) ?? []), stream]));
    for (const [operationId, original] of this.originals) if (original.hostId === hostId) this.originals.delete(operationId);
    if (!this.snapshot.content[hostId] && !this.snapshot.resyncing.includes(hostId)) return;
    const { [hostId]: _gone, ...content } = this.snapshot.content;
    this.set({ ...this.snapshot, content, resyncing: this.snapshot.resyncing.filter(id => id !== hostId) });
  }

  private expired(host: RemoteHostView): boolean {
    return host.grant.expiresAt !== undefined && host.grant.expiresAt <= this.now();
  }

  /** Ends access for every listed host whose grant has expired, and waits for the next expiry. */
  private checkExpiry(): void {
    this.cancelExpiry?.();
    this.cancelExpiry = null;
    if (this.closed) return;
    let next = Infinity;
    for (const host of this.listed.values()) {
      if (this.expired(host)) {
        if (this.snapshot.content[host.hostId] || [...this.originals.values()].some(original => original.hostId === host.hostId)) this.endAccess(host.hostId);
      } else if (host.grant.expiresAt !== undefined) next = Math.min(next, host.grant.expiresAt);
    }
    if (next !== Infinity) this.cancelExpiry = this.schedule(next, () => this.checkExpiry());
  }

  apply(message: RemoteHostsMessage): void {
    if (this.closed) return;
    if (message.kind === "hosts") {
      if (!message.enabled) return this.drop();
      const listed = new Set(message.hosts.map(host => host.hostId));
      for (const hostId of [...this.listed.keys()]) {
        if (listed.has(hostId)) continue;
        // Forgotten: like ended access, nothing that comes back for it later is applied.
        this.endAccess(hostId);
        this.listed.delete(hostId);
        this.forgotten.add(hostId);
      }
      for (const host of message.hosts) {
        const before = this.listed.get(host.hostId);
        const ended = (host.state !== null && ACCESS_ENDED.has(host.state)) || this.expired(host) || (before !== undefined && (
          before.hostKeyFingerprint !== host.hostKeyFingerprint || before.sshKeyFingerprint !== host.sshKeyFingerprint || narrowed(before.grant, host.grant)
        ));
        if (ended) this.endAccess(host.hostId);
        this.listed.set(host.hostId, host);
        this.forgotten.delete(host.hostId);
      }
      const keep = <T>(record: Readonly<Record<string, T>>) => Object.fromEntries(Object.entries(record).filter(([hostId]) => listed.has(hostId)));
      for (const [operationId, original] of this.originals) if (!listed.has(original.hostId)) this.originals.delete(operationId);
      const { content, uncertain, unreadable, resyncing } = this.snapshot;
      if (Object.keys(content).some(id => !listed.has(id)) || Object.keys(uncertain).some(id => !listed.has(id))) {
        this.set({ content: keep(content), uncertain: keep(uncertain), unreadable: keep(unreadable), resyncing: resyncing.filter(id => listed.has(id)) });
      }
      this.checkExpiry();
      // Held messages go through the same checks as any other, now that the host's access is known.
      const held = [...this.early];
      this.early.clear();
      for (const [hostId, messages] of held) if (listed.has(hostId)) for (const early of messages) this.stream(early);
      for (const hostId of listed) void this.refreshUncertain(hostId);
      return;
    }
    if (message.kind === "event" || message.kind === "sync") this.stream(message);
  }

  private stream(message: StreamMessage): void {
    if (this.closed) return;
    const { hostId } = message;
    const host = this.listed.get(hostId);
    if (!host && !this.forgotten.has(hostId)) {
      // Not listed yet: held for the next host list. A sync starts the held messages afresh.
      const held = message.kind === "sync" ? [] : this.early.get(hostId) ?? [];
      if (held.length >= EARLY_LIMIT) this.early.delete(hostId);
      else {
        held.push(message);
        this.early.set(hostId, held);
      }
      return;
    }
    // Only for a host main lists with access that has not ended, and never on a connection made before it ended.
    if (!host || (host.state !== null && ACCESS_ENDED.has(host.state)) || this.expired(host)) return;
    if (this.retired.get(hostId)?.has(message.stream)) return;
    const current = this.snapshot.content[hostId] ?? null;
    const { content, outcome } = applyRemoteStream(current, message);
    if (content !== current && content) this.set({ ...this.snapshot, content: { ...this.snapshot.content, [hostId]: content } });
    if (outcome.kind === "resync") void this.resync(hostId);
  }

  private async resync(hostId: string): Promise<void> {
    if (this.snapshot.resyncing.includes(hostId)) return;
    const epoch = this.epoch;
    const access = this.accessOf(hostId);
    this.set({ ...this.snapshot, resyncing: [...this.snapshot.resyncing, hostId] });
    let result: CallResult;
    try {
      result = await this.bridge.resync(hostId);
    } catch {
      result = { ok: false, reason: "unavailable" };
    }
    if (epoch !== this.epoch || this.closed || access !== this.accessOf(hostId)) return;
    const resyncing = this.snapshot.resyncing.filter(id => id !== hostId);
    if (result.ok) return this.set({ ...this.snapshot, resyncing });
    // Not resynced (the host is no longer connected): nothing stale is kept, so the next connection starts from a snapshot.
    const { [hostId]: _gone, ...content } = this.snapshot.content;
    this.set({ ...this.snapshot, content, resyncing });
  }

  /** Reads the host's uncertain sends from main again. */
  async refreshUncertain(hostId: string): Promise<void> {
    const epoch = this.epoch;
    const access = this.accessOf(hostId);
    let listed: Awaited<ReturnType<RemoteWorkspaceBridge["uncertain"]>>;
    try {
      listed = await this.bridge.uncertain(hostId);
    } catch {
      return;
    }
    // An answer asked for before the host was forgotten or its access ended is never applied.
    if (epoch !== this.epoch || this.closed || access !== this.accessOf(hostId) || !this.listed.has(hostId)) return;
    const still = new Set(listed.sends.map(send => send.operationId));
    for (const [operationId, original] of this.originals) if (original.hostId === hostId && !still.has(operationId)) this.originals.delete(operationId);
    this.set({
      ...this.snapshot,
      uncertain: { ...this.snapshot.uncertain, [hostId]: listed.sends },
      unreadable: { ...this.snapshot.unreadable, [hostId]: listed.unreadable },
    });
  }

  /** The cards for a host's uncertain sends; with a destination, only those concerning it. */
  cards(hostId: string, destination?: RemoteDestination): RemoteUncertainCard[] {
    const sends = this.snapshot.uncertain[hostId] ?? [];
    return sends
      .filter(send => destination === undefined || uncertainSendConcerns(send, destination))
      .map(send => remoteUncertainCard(send, this.originals.has(send.operationId)));
  }

  /** One operation; a prompt whose outcome is not known keeps its request here for "Send prompt as new". */
  async operate(destination: RemoteDestination, operation: string, params: Record<string, unknown> = {}): Promise<CallResult> {
    const epoch = this.epoch;
    const access = this.accessOf(destination.hostId);
    const original: Original = { hostId: destination.hostId, destination: structuredClone(destination), operation, params: structuredClone(params) };
    const result = await this.bridge.operate(destination, operation, params);
    if (epoch !== this.epoch || this.closed || access !== this.accessOf(destination.hostId)) return result;
    if (!result.ok && result.operationId && UNSETTLED.has(result.reason ?? "")) {
      if (operation === RESENDABLE_OPERATION) this.originals.set(result.operationId, original);
      await this.refreshUncertain(destination.hostId);
    }
    return result;
  }

  private async followUp(hostId: string, call: () => Promise<CallResult>): Promise<CallResult> {
    const result = await call();
    await this.refreshUncertain(hostId);
    return result;
  }

  checkStatus(hostId: string, operationId: string): Promise<CallResult> {
    return this.followUp(hostId, () => this.bridge.checkStatus(hostId, operationId));
  }

  retry(hostId: string, operationId: string): Promise<CallResult> {
    return this.followUp(hostId, () => this.bridge.retry(hostId, operationId));
  }

  dismiss(hostId: string, operationId: string): Promise<CallResult> {
    return this.followUp(hostId, async () => {
      const result = await this.bridge.dismiss(hostId, operationId);
      if (result.ok) this.originals.delete(operationId);
      return result;
    });
  }

  /**
   * Sends an outcome-unknown prompt's original request again under a new id,
   * after the owner accepted the duplicate warning. The earlier send stays
   * listed until it is dismissed. Nothing but a prompt is ever sent this way.
   */
  async sendAsNew(hostId: string, operationId: string): Promise<CallResult> {
    const original = this.originals.get(operationId);
    const send = this.snapshot.uncertain[hostId]?.find(entry => entry.operationId === operationId);
    if (!original || original.hostId !== hostId || !send) return { ok: false, reason: "original-not-kept" };
    if (original.operation !== RESENDABLE_OPERATION || send.operation !== RESENDABLE_OPERATION) return { ok: false, reason: "not-a-prompt" };
    if (!remoteUncertainCard(send, true).actions.includes("send-as-new")) return { ok: false, reason: "not-outcome-unknown" };
    return this.operate(original.destination, original.operation, original.params);
  }
}
