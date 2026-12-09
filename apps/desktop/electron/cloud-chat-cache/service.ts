import { randomUUID } from "node:crypto";
import {
  CloudCacheDeltaSchema, CloudCachePendingSchema, CloudCacheRangeSchema, CloudCacheTargetSchema, cloudCacheKey,
  type CloudCacheDelta, type CloudCacheKey, type CloudCacheKnown, type CloudCachePending, type CloudCacheRange, type CloudCacheTarget,
} from "../../shared/cloud-chat-cache";
import type { CloudChatCacheStore } from "./store";

export class CloudCacheAccessLost extends Error {
  constructor(readonly scope: "workspace" | "chat" = "workspace") { super("Cloud history access ended."); }
}
export class CloudCacheUnsupported extends Error {
  constructor() { super("Cloud history cache is unavailable on this server."); }
}
export class CloudCacheChanged extends Error {
  constructor() { super("Cloud cache owner or read changed."); }
}
export interface CloudCacheRequestContext { session: string; signal: AbortSignal; current(): void }
export type CloudCacheWorkspaceIdentity = { id: string; organizationId: string };
/** The workspace a reply's own request was authorized for; absent from older control planes. */
type Named = { workspace?: CloudCacheWorkspaceIdentity };
export interface CloudChatCacheSource {
  workspace(target: CloudCacheKey, context: CloudCacheRequestContext): Promise<CloudCacheWorkspaceIdentity>;
  range(target: CloudCacheKey, fromIndex: number, toIndex: number, context: CloudCacheRequestContext): Promise<CloudCacheRange & Named>;
  since(target: CloudCacheKey, revision: number, context: CloudCacheRequestContext): Promise<CloudCacheDelta & Named>;
  /** The chat's latest `limit` rows and their revision from one read; null where the server refuses the option. */
  tail?(target: CloudCacheKey, limit: number, context: CloudCacheRequestContext): Promise<(CloudCacheRange & Named) | null>;
  pending(target: CloudCacheKey, context: CloudCacheRequestContext): Promise<(CloudCachePending & Named) | null>;
}
interface Queued { id: string; window: number; cancel(): void }
interface Binding { owner: string; session: string; client: string; lease: string; stop: AbortController }
interface Refresh { range: CloudCacheRange; replaced: boolean; cached?: true }
interface Flight<T> {
  key: CloudCacheKey; owner: string; session: string; variant: string; stop: AbortController;
  readers: Map<Binding, Promise<T>>; result: Promise<T>;
}
const changed = () => new CloudCacheChanged();
/** `stage` is a closed class for main.log (commands.ts): never a path, id or value. */
const unavailable = (stage = "service_check") => Object.assign(new Error("Cloud history cache unavailable."), { stage });
/** Per-process refresh outcomes for the launch summary line: closed names, counts only. */
export type CloudCacheOutcome = "served" | "continued" | "replaced" | "filled" | "unstored" | "without_known";

export class CloudChatCacheService {
  private readonly bindings = new Map<number, Binding>();
  private readonly flights = new Map<string, Flight<Refresh>>();
  private readonly pendingFlights = new Map<string, Flight<CloudCachePending | null>>();
  private readonly beforeFlights = new Map<string, Flight<CloudCacheRange | null>>();
  private closed = false;
  private readonly counts = new Map<CloudCacheOutcome, number>();
  private count(outcome: CloudCacheOutcome): void { this.counts.set(outcome, (this.counts.get(outcome) ?? 0) + 1); }
  outcomes(): ReadonlyMap<CloudCacheOutcome, number> { return this.counts; }
  /** Rows held for the open line: chats and messages, counts only. */
  stats(): { chats: number; messages: number } { return this.deps.store.stats(); }
  constructor(private readonly deps: {
    store: CloudChatCacheStore; source: CloudChatCacheSource;
    identity(): { owner: string; session: string } | null;
    /** A revision hint either started a read (true) or was answered by a stored or in-flight one (false). */
    hinted?(caused: boolean): void;
    /** The history revision the account stream proves current for a chat (its subscribe answer, raised by later
     * notices), waiting while that answer is due; undefined when it cannot prove one. */
    proven?(key: CloudCacheKey): Promise<number | undefined>;
  }) {}

  bind(window: number, owner: string, client: string): string {
    const identity = this.deps.identity();
    if (this.closed || !identity || identity.owner !== owner || !client || client.length > 128) throw changed();
    const previous = this.bindings.get(window);
    if (previous?.owner === owner && previous.session === identity.session && previous.client === client && !previous.stop.signal.aborted) return previous.lease;
    this.release(window);
    this.deps.store.bindAccount(owner, identity.session);
    const next: Binding = { ...identity, client, lease: randomUUID(), stop: new AbortController() };
    this.bindings.set(window, next);
    return next.lease;
  }

  private binding(window: number, lease: string): Binding {
    const binding = this.bindings.get(window), identity = this.deps.identity();
    if (this.closed || !binding || binding.lease !== lease || binding.stop.signal.aborted ||
      identity?.owner !== binding.owner || identity.session !== binding.session) throw changed();
    return binding;
  }
  private key(binding: Binding, target: CloudCacheTarget): CloudCacheKey { return { owner: binding.owner, ...CloudCacheTargetSchema.parse(target) }; }

  release(window: number): void {
    this.cancelQueued(entry => entry.window === window);
    const binding = this.bindings.get(window);
    binding?.stop.abort(); this.bindings.delete(window);
    this.deps.store.protect(String(window), null);
    if (binding) for (const flights of [this.flights, this.pendingFlights, this.beforeFlights]) for (const [key, flight] of flights) {
      flight.readers.delete(binding);
      if (!flight.readers.size) { flight.stop.abort(); flights.delete(key); }
    }
  }
  unbind(window: number, lease: string): void { this.binding(window, lease); this.release(window); }
  sessionChanged(): void { this.retirements++; this.cancelQueued(() => true); for (const window of this.bindings.keys()) this.release(window); }
  retireOwner(owner: string, session?: string): void {
    this.retirements++; this.cancelQueued(() => true);
    for (const [window, binding] of this.bindings) if (binding.owner === owner &&
      (session === undefined || binding.session === session)) this.release(window);
    this.deps.store.retireOwner(owner, session);
  }
  close(): void { this.sessionChanged(); this.closed = true; }

  read(window: number, lease: string, target: CloudCacheTarget, limit: number): CloudCacheRange | null {
    const binding = this.binding(window, lease), key = this.key(binding, target);
    return this.deps.store.readTail(key, limit);
  }
  readBefore(window: number, lease: string, target: CloudCacheTarget, revision: number, before: string, limit: number): CloudCacheRange | null {
    const key = this.key(this.binding(window, lease), target);
    return this.deps.store.readBefore(key, revision, before, limit);
  }
  readPending(window: number, lease: string, target: CloudCacheTarget): CloudCachePending | null {
    return this.deps.store.readPending(this.key(this.binding(window, lease), target));
  }
  list(window: number, lease: string, after: string | null): { items: CloudCacheTarget[]; nextAfter: string | null } {
    return this.deps.store.list(this.binding(window, lease).owner, after);
  }
  protect(window: number, lease: string, target: CloudCacheTarget | null): void {
    const binding = this.binding(window, lease);
    this.deps.store.protect(String(window), target && this.key(binding, target));
  }
  private cancel(keep: (flight: Flight<unknown>) => boolean): void {
    for (const flights of [this.flights, this.pendingFlights, this.beforeFlights]) for (const [id, flight] of flights)
      if (!keep(flight)) { flight.stop.abort(); flights.delete(id); }
  }
  private readonly queued = new Set<Queued>();
  private cancelQueued(match: (entry: Queued) => boolean): void {
    for (const entry of [...this.queued]) if (match(entry)) { this.queued.delete(entry); entry.cancel(); }
  }
  /** Advances on any forget of a target or owner-wide retirement; queued continuations compare it. */
  private readonly forgotten = new Map<string, number>();
  private retirements = 0;
  private generation(id: string): string { return `${this.retirements}:${this.forgotten.get(id) ?? 0}`; }
  private forgetGeneration(id: string): void {
    this.cancelQueued(entry => entry.id === id);
    const next = (this.forgotten.get(id) ?? 0) + 1;
    this.forgotten.delete(id); this.forgotten.set(id, next);
    // Evicting a record could reset a target's generation, so an eviction cancels every queued continuation instead.
    while (this.forgotten.size > 4096) { this.forgotten.delete(this.forgotten.keys().next().value!); this.retirements++; this.cancelQueued(() => true); }
  }

  forget(window: number, lease: string, target: CloudCacheTarget): void {
    const key = this.key(this.binding(window, lease), target), id = cloudCacheKey(key);
    this.forgetGeneration(id);
    this.cancel(flight => cloudCacheKey(flight.key) !== id);
    this.deps.store.forget(key);
  }

  private subscribe<T>(window: number, lease: string, owner: Binding, flight: Flight<T>): Promise<T> {
    const previous = flight.readers.get(owner);
    if (previous) return previous;
    const current = () => { if (this.binding(window, lease) !== owner) throw changed(); };
    const result = flight.result.then(value => { current(); return value; }, error => { current(); throw error; });
    flight.readers.set(owner, result);
    return result;
  }

  /** `known` is the chat's {revision, messageCount} from a chats.list read that just proved access. A matching cache
   * answers with no network read; a different one continues once from the cached revision. */
  refresh(window: number, lease: string, target: CloudCacheTarget, limit: number, known?: CloudCacheKnown, atLeast?: number): Promise<Refresh> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) return Promise.reject(unavailable());
    if (atLeast !== undefined && !known) return this.refreshAtLeast(window, lease, target, limit, atLeast);
    if (known) try {
      const key = this.key(this.binding(window, lease), target), saved = this.deps.store.metadata(key);
      if (saved?.revision === known.revision && saved.messageCount === known.messageCount) {
        const cached = this.deps.store.readRange(key, Math.max(0, known.messageCount - limit), known.messageCount);
        if (cached?.revision === known.revision) { this.count("served"); return Promise.resolve({ range: cached, replaced: false, cached: true }); }
      }
    } catch (error) { return Promise.reject(error); }
    // With no hint that reaches the stored copy (a relaunched renderer warming its restored chats), the account stream's
    // baseline can still prove it current, so only chats that changed are read. A list revision above the stored one
    // always reads.
    if (this.deps.proven) {
      let key: CloudCacheKey;
      try { key = this.key(this.binding(window, lease), target); } catch (error) { return Promise.reject(error); }
      const saved = this.deps.store.metadata(key);
      if (saved && (!known || known.revision <= saved.revision)) {
        return this.deps.proven(key).catch(() => undefined).then(revision => revision !== undefined && revision >= (known?.revision ?? 0)
          ? this.refreshAtLeast(window, lease, target, limit, revision, false)
          : this.refreshRead(window, lease, target, limit, known));
      }
    }
    return this.refreshRead(window, lease, target, limit, known);
  }

  private refreshRead(window: number, lease: string, target: CloudCacheTarget, limit: number, known?: CloudCacheKnown): Promise<Refresh> {
    const variant = known ? `${limit}:known:${known.revision}:${known.messageCount}` : String(limit);
    // A newer known revision never completes from an observation started for older metadata, and never cancels it:
    // it waits for that flight, then continues from what it stored.
    try {
      const id = cloudCacheKey(this.key(this.binding(window, lease), target));
      const previous = this.flights.get(id);
      if (known && previous && previous.variant !== variant && previous.variant.startsWith(`${limit}:known:`)) {
        // The queued continuation belongs to its target: a forget (or owner/session change) while it waits cancels it,
        // so it can never recreate what was just forgotten.
        const generation = this.generation(id);
        // Registered so a forget, unbind or retirement releases it at once rather than when the predecessor settles.
        const waiting = new Promise<void>((resolve, reject) => {
          const entry: Queued = { id, window, cancel: () => reject(changed()) };
          this.queued.add(entry);
          void previous.result.then(() => undefined, () => undefined).then(() => { this.queued.delete(entry); resolve(); });
        });
        return waiting.then(() => {
          if (this.generation(id) !== generation) throw changed();
          return this.refresh(window, lease, target, limit, known);
        });
      }
    } catch (error) { return Promise.reject(error); }
    return this.start(window, lease, target, this.flights, variant, (key, context) => {
      if (!known) this.count("without_known");
      return this.update(key, limit, context, !!known);
    });
  }

  /**
   * `atLeast` is a revision a notice announced (the account stream). A stored revision that reaches it answers with no
   * read. A read in flight is waited for, never joined blindly: it may have started before the announced change, so
   * its answer is checked against `atLeast` too. Only a revision no read has reached starts one, as the same variant
   * a relay-driven read uses, so that read joins it: one messages.since per change whichever path announces it first.
   */
  private refreshAtLeast(window: number, lease: string, target: CloudCacheTarget, limit: number, atLeast: number, hint = true): Promise<Refresh> {
    if (!Number.isSafeInteger(atLeast) || atLeast < 0) return Promise.reject(unavailable());
    let id: string;
    try {
      const key = this.key(this.binding(window, lease), target), saved = this.deps.store.metadata(key);
      if (saved && saved.revision >= atLeast) {
        const cached = this.deps.store.readRange(key, Math.max(0, saved.messageCount - limit), saved.messageCount);
        if (cached?.revision === saved.revision) {
          this.count("served"); if (hint) this.deps.hinted?.(false);
          return Promise.resolve({ range: cached, replaced: false, cached: true });
        }
      }
      id = cloudCacheKey(key);
    } catch (error) { return Promise.reject(error); }
    const previous = this.flights.get(id);
    if (previous) {
      const generation = this.generation(id);
      const waiting = new Promise<void>((resolve, reject) => {
        const entry: Queued = { id, window, cancel: () => reject(changed()) };
        this.queued.add(entry);
        void previous.result.then(() => undefined, () => undefined).then(() => { this.queued.delete(entry); resolve(); });
      });
      return waiting.then(() => {
        if (this.generation(id) !== generation) throw changed();
        return this.refreshAtLeast(window, lease, target, limit, atLeast, hint);
      });
    }
    if (hint) this.deps.hinted?.(true);
    return this.start(window, lease, target, this.flights, String(limit), (key, context) => this.update(key, limit, context));
  }

  /** `proven` is the chat's queue revision this Mac holds proof is current (live receipt push, no repair owed). When it
   * equals the stored snapshot's, the snapshot is answered with no request. */
  refreshPending(window: number, lease: string, target: CloudCacheTarget, proven?: number): Promise<CloudCachePending | null> {
    if (proven !== undefined) try {
      if (!Number.isSafeInteger(proven) || proven < 0) return Promise.reject(unavailable());
      const stored = this.deps.store.readPending(this.key(this.binding(window, lease), target));
      if (stored?.queueRevision === proven) return Promise.resolve(stored);
    } catch (error) { return Promise.reject(error); }
    return this.start(window, lease, target, this.pendingFlights, "receipts", async (key, context) => {
      const value = await this.deps.source.pending(key, context); context.current();
      await this.verify(key, value?.workspace, context); context.current();
      if (value === null) return null;
      const pending = CloudCachePendingSchema.parse(value);
      this.deps.store.putPending(key, pending);
      context.current();
      return pending;
    });
  }

  refreshBefore(window: number, lease: string, target: CloudCacheTarget, before: string, limit: number): Promise<CloudCacheRange | null> {
    if (!before || before.length > 256 || !Number.isSafeInteger(limit) || limit < 1 || limit > 500) return Promise.reject(unavailable());
    return this.start(window, lease, target, this.beforeFlights, JSON.stringify([before, limit]), async (key, context) => {
      const saved = this.deps.store.metadata(key), index = this.deps.store.cursorIndex(key, before);
      if (!saved || index === null) { await this.verify(key, undefined, context); context.current(); return null; }
      const from = Math.max(0, index - limit);
      const reply = await this.deps.source.range(key, from, index, context); context.current();
      await this.verify(key, reply.workspace, context); context.current();
      const page = CloudCacheRangeSchema.parse(reply);
      if (page.revision !== saved.revision || page.messageCount !== saved.messageCount || page.fromIndex !== from || page.toIndex !== index ||
        this.deps.store.metadata(key)?.revision !== saved.revision) return null;
      this.deps.store.putRange(key, page);
      return page;
    });
  }

  private start<T>(window: number, lease: string, target: CloudCacheTarget, flights: Map<string, Flight<T>>, variant: string,
    update: (key: CloudCacheKey, context: CloudCacheRequestContext) => Promise<T>): Promise<T> {
    let owner: Binding, key: CloudCacheKey;
    try {
      owner = this.binding(window, lease); key = this.key(owner, target);
    } catch (error) { return Promise.reject(error); }
    const id = cloudCacheKey(key);
    const previous = flights.get(id);
    if (previous?.variant === variant && previous.session === owner.session) return this.subscribe(window, lease, owner, previous);
    if (previous) { previous.stop.abort(); flights.delete(id); }
    const flight: Flight<T> = { key, owner: owner.owner, session: owner.session, variant,
      stop: new AbortController(), readers: new Map(), result: undefined! };
    const current = () => {
      const identity = this.deps.identity();
      if (this.closed || identity?.owner !== flight.owner || identity.session !== flight.session ||
        flights.get(id) !== flight || flight.stop.signal.aborted) throw changed();
    };
    const context = { session: owner.session, signal: flight.stop.signal, current };
    flights.set(id, flight);
    flight.result = update(key, context).catch(error => {
      current();
      if (error instanceof CloudCacheAccessLost) {
        if (error.scope === "chat") {
          this.forgetGeneration(cloudCacheKey(key));
          this.cancel(other => cloudCacheKey(other.key) !== cloudCacheKey(key)); this.deps.store.forget(key);
        } else {
          this.retirements++; this.cancelQueued(() => true);
          this.cancel(other => other.key.owner !== key.owner || other.key.organizationId !== key.organizationId || other.key.workspaceId !== key.workspaceId);
          this.deps.store.forgetWorkspace(key.owner, key.organizationId, key.workspaceId);
        }
      }
      throw error;
    }).finally(() => { if (flights.get(id) === flight) flights.delete(id); });
    return this.subscribe(window, lease, owner, flight);
  }

  /** Every reply is checked before anything from it is stored or returned. A reply naming its workspace proves the
   * scope its own request was authorized for; without one (an older control plane) the workspace is read first. */
  private async verify(key: CloudCacheKey, named: CloudCacheWorkspaceIdentity | undefined, context: CloudCacheRequestContext,
    proven = false): Promise<void> {
    context.current();
    if (!named && proven) return;
    const workspace = named ?? await this.deps.source.workspace(key, context); context.current();
    if (workspace.id !== key.workspaceId || workspace.organizationId !== key.organizationId) throw unavailable("service_workspace");
  }

  private async update(key: CloudCacheKey, limit: number, context: CloudCacheRequestContext, proven = false): Promise<Refresh> {
    let metadata = this.deps.store.metadata(key), replaced = false;
    if (metadata) {
      const reply = await this.deps.source.since(key, metadata.revision, context); context.current();
      await this.verify(key, reply.workspace, context, proven); context.current(); proven = true;
      const delta = CloudCacheDeltaSchema.parse(reply);
      if (delta.resync) {
        // Keep the confirmed snapshot until a validated replacement commits: putRange of the newer revision replaces
        // the old lineage in one transaction, and a failed replacement read leaves it readable.
        if (this.deps.store.metadata(key)?.revision !== metadata.revision) throw changed();
        const id = cloudCacheKey(key);
        for (const flights of [this.pendingFlights, this.beforeFlights]) {
          flights.get(id)?.stop.abort(); flights.delete(id);
        }
        replaced = true;
      } else if (delta.fromRevision !== metadata.revision || !this.deps.store.applyDelta(key, delta)) {
        throw unavailable("service_delta");
      }
      metadata = { revision: delta.revision, messageCount: delta.messageCount };
    } else {
      const tail = await this.deps.source.tail?.(key, limit, context); context.current();
      if (tail) {
        await this.verify(key, tail.workspace, context, proven); context.current();
        const page = CloudCacheRangeSchema.parse(tail);
        if (page.toIndex !== page.messageCount || page.fromIndex !== Math.max(0, page.messageCount - limit)) throw unavailable("service_page_moved");
        return this.commit(key, page, this.deps.store.metadata(key) ? "continued" : "filled", false, context);
      }
      const reply = await this.deps.source.range(key, 0, 0, context); context.current();
      await this.verify(key, reply.workspace, context, proven); context.current(); proven = true;
      const probe = CloudCacheRangeSchema.parse(reply);
      if (probe.fromIndex !== 0 || probe.toIndex !== 0) throw unavailable("service_probe");
      metadata = probe;
    }
    const outcome: CloudCacheOutcome = replaced ? "replaced" : this.deps.store.metadata(key) ? "continued" : "filled";
    const from = Math.max(0, metadata.messageCount - limit);
    const cached = this.deps.store.readRange(key, from, metadata.messageCount);
    if (cached?.revision === metadata.revision) { context.current(); this.count(outcome); return { range: cached, replaced }; }
    const reply = await this.deps.source.range(key, from, metadata.messageCount, context); context.current();
    await this.verify(key, reply.workspace, context, proven); context.current();
    const page = CloudCacheRangeSchema.parse(reply);
    if (page.revision !== metadata.revision || page.fromIndex !== from || page.toIndex !== metadata.messageCount || page.messageCount !== metadata.messageCount) throw unavailable("service_page_moved");
    return this.commit(key, page, outcome, replaced, context);
  }

  private commit(key: CloudCacheKey, page: CloudCacheRange, outcome: CloudCacheOutcome, replaced: boolean, context: CloudCacheRequestContext): Refresh {
    // A refused store (capacity) still answers this read from the page; it is counted, never silent.
    const stored = this.deps.store.putRange(key, page);
    context.current();
    if ((this.deps.store.metadata(key)?.revision ?? page.revision) > page.revision) throw changed();
    this.count(stored ? outcome : "unstored");
    return { range: page, replaced };
  }
}
