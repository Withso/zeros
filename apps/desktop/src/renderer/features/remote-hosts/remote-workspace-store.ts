import type { RemoteDestination } from "@zeros/protocol/remote-host";
import type { RemoteHostBridge, RemoteHostsMessage, RemoteUncertainSend } from "../../platform/bridge/remote-host-bridge";
import { applyRemoteStream, type RemoteHostContent } from "./remote-host-stream";
import { remoteUncertainCard, uncertainSendConcerns, type RemoteUncertainCard } from "./remote-uncertain-sends";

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
 * The original request of each operation sent through this store is kept in
 * memory, keyed by its operation id, only so "Send as new" can send the same
 * text again under a new id after an outcome-unknown result. It is never
 * persisted, and it goes when the send settles, is dismissed or the store closes.
 */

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

export class RemoteWorkspaceStore {
  private snapshot: RemoteWorkspaceSnapshot = EMPTY_REMOTE_WORKSPACE_SNAPSHOT;
  private readonly listeners = new Set<() => void>();
  private readonly originals = new Map<string, Original>();
  /** Moved on whenever everything is dropped: work started before that hands nothing back. */
  private epoch = 0;
  private closed = false;

  constructor(private readonly bridge: RemoteWorkspaceBridge) {}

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
    this.set(EMPTY_REMOTE_WORKSPACE_SNAPSHOT);
  }

  /** This gate-on period ended: everything goes, and nothing later is applied. */
  close(): void {
    this.closed = true;
    this.drop();
  }

  apply(message: RemoteHostsMessage): void {
    if (this.closed) return;
    if (message.kind === "hosts") {
      if (!message.enabled) return this.drop();
      const listed = new Set(message.hosts.map(host => host.hostId));
      const keep = <T>(record: Readonly<Record<string, T>>) => Object.fromEntries(Object.entries(record).filter(([hostId]) => listed.has(hostId)));
      for (const [operationId, original] of this.originals) if (!listed.has(original.hostId)) this.originals.delete(operationId);
      const { content, uncertain, unreadable, resyncing } = this.snapshot;
      if (Object.keys(content).some(id => !listed.has(id)) || Object.keys(uncertain).some(id => !listed.has(id))) {
        this.set({ content: keep(content), uncertain: keep(uncertain), unreadable: keep(unreadable), resyncing: resyncing.filter(id => listed.has(id)) });
      }
      for (const hostId of listed) void this.refreshUncertain(hostId);
      return;
    }
    if (message.kind !== "event" && message.kind !== "sync") return;
    const { hostId } = message;
    const current = this.snapshot.content[hostId] ?? null;
    const { content, outcome } = applyRemoteStream(current, message);
    if (content !== current && content) this.set({ ...this.snapshot, content: { ...this.snapshot.content, [hostId]: content } });
    if (outcome.kind === "resync") void this.resync(hostId);
  }

  private async resync(hostId: string): Promise<void> {
    if (this.snapshot.resyncing.includes(hostId)) return;
    const epoch = this.epoch;
    this.set({ ...this.snapshot, resyncing: [...this.snapshot.resyncing, hostId] });
    let result: CallResult;
    try {
      result = await this.bridge.resync(hostId);
    } catch {
      result = { ok: false, reason: "unavailable" };
    }
    if (epoch !== this.epoch || this.closed) return;
    const resyncing = this.snapshot.resyncing.filter(id => id !== hostId);
    if (result.ok) return this.set({ ...this.snapshot, resyncing });
    // Not resynced (the host is no longer connected): nothing stale is kept, so the next connection starts from a snapshot.
    const { [hostId]: _gone, ...content } = this.snapshot.content;
    this.set({ ...this.snapshot, content, resyncing });
  }

  /** Reads the host's uncertain sends from main again. */
  async refreshUncertain(hostId: string): Promise<void> {
    const epoch = this.epoch;
    let listed: Awaited<ReturnType<RemoteWorkspaceBridge["uncertain"]>>;
    try {
      listed = await this.bridge.uncertain(hostId);
    } catch {
      return;
    }
    if (epoch !== this.epoch || this.closed) return;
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

  /** One operation; an outcome that is not known keeps its request here for "Send as new". */
  async operate(destination: RemoteDestination, operation: string, params: Record<string, unknown> = {}): Promise<CallResult> {
    const epoch = this.epoch;
    const original: Original = { hostId: destination.hostId, destination: structuredClone(destination), operation, params: structuredClone(params) };
    const result = await this.bridge.operate(destination, operation, params);
    if (epoch !== this.epoch || this.closed) return result;
    if (!result.ok && result.operationId && UNSETTLED.has(result.reason ?? "")) {
      this.originals.set(result.operationId, original);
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
   * Sends an outcome-unknown operation's original request again under a new
   * id, after the owner accepted the duplicate warning. The earlier send stays
   * listed until it is dismissed.
   */
  async sendAsNew(hostId: string, operationId: string): Promise<CallResult> {
    const original = this.originals.get(operationId);
    const send = this.snapshot.uncertain[hostId]?.find(entry => entry.operationId === operationId);
    if (!original || original.hostId !== hostId || !send) return { ok: false, reason: "original-not-kept" };
    if (!remoteUncertainCard(send, true).actions.includes("send-as-new")) return { ok: false, reason: "not-outcome-unknown" };
    return this.operate(original.destination, original.operation, original.params);
  }
}
