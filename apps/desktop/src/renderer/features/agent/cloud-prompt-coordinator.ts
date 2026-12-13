import type { CloudPromptReceiptFrame } from "@zeros/protocol/cloud-v2-prompts";
import { CloudPromptChannel, promptOwnerKey, type CloudPromptApi, type CloudPromptJournal, type CloudPromptOwner,
  type PromptJournalRecord } from "./cloud-prompt-channel";
import { cloudPromptSyncMetrics, type CloudPromptReadCause, type CloudPromptRepairCause, type CloudPromptSyncMetrics } from "./cloud-prompt-sync-metrics";

type Waiter = { resolve(): void; reject(error: Error): void };
type Job = { waiters: Waiter[]; channel: CloudPromptChannel; current(): boolean; retired: boolean; running: boolean; refreshing: boolean; committing: boolean; due: number; recover: boolean; requested: boolean; readStartedAt: number;
  /** Why a status read was asked for; a wake without one only delivers while receipts are pushed. */
  cause?: CloudPromptReadCause;
  /** A pushed stream left this Mac a read it must complete, retried until one succeeds. */
  owed?: CloudPromptRepairCause; repairing?: boolean; retryMs: number;
  /** A cause read owed by a conversation no longer open: it resumes when the conversation is opened again. */
  causeSuspended?: boolean;
  /** The last owed read left a cancellation's cause unread and its one immediate follow-up was granted. */
  causeFollowed?: boolean;
  /** The receipt stream the last complete status read was made on; its revision is proof only on that stream. */
  provenStream?: number };
/** Refresh signals that land together (hydrate, ENGINE_READY, chat focus) share one follow-up read. */
const REFRESH_SPACING_MS = 1_000;
/** A committed prompt's status is re-read this often while nothing else asks for it. */
const POLL_MS = 2_000;
/** While the live connection is up, its turn events wake each read; the timer is only a safety net. */
const LIVE_POLL_MS = 15_000;
/** While receipts are pushed, a pending prompt's status is still read this often. */
const SAFETY_MS = 120_000;
/** The same, once a read on the current stream proved the queue: a gap, a resync, a pause or a new stream already
 * owes or asks for a read, so this one only covers a receipt lost with no such signal. */
const PROVEN_SAFETY_MS = 600_000;
/** Opening a proven chat with an unsettled turn reads at most this often. */
const FOCUS_READ_MS = 30_000;
/** An owed read that failed is retried after a growing delay, up to this bound. */
const REPAIR_RETRY_MAX_MS = 60_000;
const REPAIR_READS: Record<CloudPromptRepairCause, CloudPromptReadCause> = { gap: "gap", unknown: "foreignPayload", resync: "resync", attach: "focus", cause: "cause" };

/** One bounded scheduler for explicit durable work, shared by every chat view.
 * It never opens a bridge or wakes a VM. Idle conversations have no timer. */
export class CloudPromptCoordinator {
  private readonly jobs = new Map<string, Job>();
  private timer?: ReturnType<typeof setTimeout>;
  private closed = false;
  private inFlight = 0;
  /** `waiting`: the owner's workspace is not ready (stopped, waking, provisioning). Committed prompts then wait for
   * readiness (refreshPending) instead of re-reading their status every 2 s; undelivered prompts still deliver.
   * `push`: the owner's live connection pushes receipt status (prompt-receipts-v1). */
  constructor(readonly journal: CloudPromptJournal, private readonly idle: () => void = () => {},
    private readonly waiting: (owner: CloudPromptOwner) => boolean = () => false,
    private readonly live: (owner: CloudPromptOwner) => boolean = () => false,
    private readonly push: (owner: CloudPromptOwner) => boolean = () => false,
    private readonly metrics: CloudPromptSyncMetrics = cloudPromptSyncMetrics,
    private readonly stream: (owner: CloudPromptOwner) => number | undefined = () => undefined,
    /** The conversation is open on this Mac. Only a cancellation's cause read waits for it; delivery and Stop never do. */
    private readonly open: (owner: CloudPromptOwner) => boolean = () => true) {}
  private parked(job: Job): boolean { return !job.channel.needsDelivery && this.waiting(job.channel.owner); }
  /** A plain status poll (nothing requested it) waits longer while the live connection is up. Checked at each tick,
   * so a dropped connection returns to the short interval at once. A Send or Stop still to deliver keeps the short
   * retry: the server cannot announce work that never reached it. */
  private dueAt(job: Job): number {
    if (job.requested || job.owed || job.due === Infinity || job.due <= 0 || job.channel.needsDelivery) return job.due;
    return this.push(job.channel.owner) ? job.due - POLL_MS + (this.provenQueueRevision(job.channel) === undefined ? SAFETY_MS : PROVEN_SAFETY_MS)
      : this.live(job.channel.owner) ? job.due - POLL_MS + LIVE_POLL_MS : job.due;
  }
  owns(channel: CloudPromptChannel): boolean {
    const job = this.jobs.get(promptOwnerKey(channel.owner));
    return job?.channel === channel && job.current();
  }
  private retire(job: Job): void {
    job.retired = true;
    for (const waiter of job.waiters.splice(0)) waiter.reject(new Error("The cloud account or owner changed."));
  }
  channel(owner: CloudPromptOwner, api: CloudPromptApi, current: () => boolean, changed: (record: PromptJournalRecord) => void): CloudPromptChannel {
    const key = promptOwnerKey(owner), old = this.jobs.get(key);
    if (old?.current()) return old.channel;
    if (old) { this.retire(old); this.jobs.delete(key); }
    if (this.jobs.size >= 64) {
      // An evicted conversation's suspended cause read is rebuilt from its journal when it is opened again (tick).
      for (const [key, job] of this.jobs) if (!job.running && !job.committing && (!job.current() || !job.requested && !job.owed && !job.channel.pending)) { this.retire(job); this.jobs.delete(key); break; }
      if (this.jobs.size >= 64) throw new Error("Finish an active cloud conversation before opening another.");
    }
    const job: Job = { waiters: [], retired: false, running: false, refreshing: false, committing: false, due: 0, recover: false, requested: false, readStartedAt: -Infinity, retryMs: 0,
      current: () => !this.closed && !job.retired && current(),
      channel: new CloudPromptChannel(owner, this.journal, api, () => job.current(), changed, this.metrics),
    };
    this.jobs.set(key, job); return job.channel;
  }
  /** `cause` asks for a status read. Without one, a wake only delivers while receipts are pushed. */
  wake(channel: CloudPromptChannel, recover = false, cause?: CloudPromptReadCause): void {
    const job = this.jobs.get(promptOwnerKey(channel.owner));
    if (!job || job.channel !== channel || !job.current()) return;
    if (job.causeSuspended && this.open(channel.owner)) { job.causeSuspended = false; this.repair(job, "cause"); }
    // A chat whose queue the live stream already proves needs no read to be shown: its receipts arrive pushed, and an
    // unknown, gapped or resynced one owes a read of its own. One with an unsettled turn still reads, spaced out, so
    // opening it recovers a final receipt lost with no such signal.
    if (cause === "focus" && this.provenQueueRevision(channel) !== undefined &&
        (!channel.pending || Date.now() - job.readStartedAt < FOCUS_READ_MS)) { cause = undefined; recover = false; }
    job.requested = true; job.recover ||= recover; job.cause ??= cause;
    job.due = this.followUp(job);
    this.schedule(Math.max(0, job.due - Date.now()));
  }
  /** Work to send or confirm goes at once; a plain status refresh waits out the spacing. */
  private followUp(job: Job): number {
    return job.recover && !job.waiters.length && !job.channel.pending ? job.readStartedAt + REFRESH_SPACING_MS : 0;
  }
  /** Foreground Send starts its HTTPS commit immediately, within the same
   * global concurrency bound as recovery. Resolves before status/history reads. */
  flush(channel: CloudPromptChannel): Promise<void> {
    const job = this.jobs.get(promptOwnerKey(channel.owner));
    if (!job || job.channel !== channel || !job.current()) return Promise.reject(new Error("The cloud account or owner changed."));
    const result = new Promise<void>((resolve, reject) => { job.waiters.push({ resolve, reject }); });
    job.requested = true; job.due = 0; void this.tick(); return result;
  }
  refreshPending(matches: (owner: CloudPromptOwner) => boolean = () => true, cause: CloudPromptReadCause = "focus"): void {
    for (const job of this.jobs.values()) if (job.channel.pending && matches(job.channel.owner)) { job.requested = true; job.cause ??= cause; job.due = 0; }
    this.schedule(0);
  }
  /** The channel's queue revision, only while its receipts are pushed and no read is owed or under way for a repair. */
  provenQueueRevision(channel: CloudPromptChannel): number | undefined {
    const job = this.jobs.get(promptOwnerKey(channel.owner));
    if (!job || job.channel !== channel || !job.current() || job.owed || job.repairing || !this.push(channel.owner)) return undefined;
    const stream = this.stream(channel.owner);
    if (stream === undefined || job.provenStream !== stream) return undefined;
    return channel.queueRevision;
  }
  /** A pushed receipt for a conversation this Mac already holds a channel for. */
  receipt(channel: CloudPromptChannel, frame: CloudPromptReceiptFrame): void {
    const job = this.jobs.get(promptOwnerKey(channel.owner));
    if (!job || job.channel !== channel || !job.current()) return;
    void channel.applyReceipt(frame).then(({ outcome, repair }) => {
      this.metrics.frame(outcome);
      if (repair) this.repair(job, repair);
    }, () => this.repair(job, "gap"));
  }
  /** The live connection (re)attached: pending conversations and the one on screen read once. Under push no later event
   * wakes a read, so there each read is owed until it succeeds; elsewhere the reads are as before. */
  reattached(visible?: CloudPromptChannel): void {
    const pushed = (job: Job) => job.current() && this.push(job.channel.owner);
    for (const job of this.jobs.values()) if (pushed(job) && (job.channel.pending || job.channel === visible)) {
      if (job.channel === visible) job.recover = true;
      this.repair(job, "attach");
    }
    this.refreshPending(owner => !this.push(owner));
    if (visible && !this.push(visible.owner)) this.wake(visible, true, "focus");
  }
  /** Notices may have been lost: every pending conversation that matches, and the one on screen, reads once. */
  resync(matches: (owner: CloudPromptOwner) => boolean, visible?: CloudPromptChannel): void {
    for (const job of this.jobs.values()) if (job.current() && matches(job.channel.owner) && (job.channel.pending || job.channel === visible))
      this.repair(job, "resync");
  }
  private repair(job: Job, cause: CloudPromptRepairCause): void {
    if (!job.current()) return;
    this.metrics.repair(cause);
    // Another device's message needs its payload; that read also covers a gap or resync. A cause read gives way to any
    // other: a read that leaves a cancellation's cause unread owes one after it (tick).
    if (cause === "cause" && !job.owed && !this.open(job.channel.owner)) { job.causeSuspended = true; return; }
    if (job.owed && (cause === "cause" || job.owed !== "cause" && (job.owed === "unknown" || cause !== "unknown"))) return;
    const waiting = job.owed !== undefined;
    job.owed = cause;
    if (waiting) return; // Keeps its retry delay; the pending read already covers this request.
    job.due = 0; this.schedule(0);
  }
  async erase(owner: CloudPromptOwner): Promise<void> {
    const key = promptOwnerKey(owner), job = this.jobs.get(key);
    if (job) this.retire(job);
    this.jobs.delete(key); await this.journal.erase(owner);
  }
  stop(): void { this.closed = true; clearTimeout(this.timer); for (const job of this.jobs.values()) this.retire(job); this.jobs.clear(); }
  private schedule(ms: number): void {
    if (this.closed) return;
    if (this.timer) { if (ms) return; clearTimeout(this.timer); }
    this.timer = setTimeout(() => { this.timer = undefined; void this.tick(); }, ms);
  }
  private wanted(job: Job): boolean { return job.requested || !!job.owed || job.channel.pending; }
  private async tick(): Promise<void> {
    if (this.closed) return;
    const now = Date.now(), ready: Job[] = [];
    for (const [key, job] of this.jobs) {
      if (!job.current()) { this.retire(job); this.jobs.delete(key); continue; }
      // A closed conversation's cause waits for it to open again, so a failing read does not retry for it meanwhile.
      // A cause read the journal no longer needs (this Mac's Stop proved, meanwhile, that it made the cancellation) is dropped.
      if (!job.running && job.owed === "cause" && job.channel.hasSnapshot && !job.channel.causeOwed) { job.owed = undefined; job.retryMs = 0; job.causeFollowed = false; }
      if (!job.running && job.owed === "cause" && !this.open(job.channel.owner)) {
        job.owed = undefined; job.causeSuspended = true; job.retryMs = 0; job.causeFollowed = false;
      }
      if (!job.committing && ((!job.running && this.dueAt(job) <= now && this.wanted(job)) ||
          job.refreshing && job.waiters.length > 0)) ready.push(job);
    }
    // Foreground commits never wait behind their own status/history read. The
    // overlap still consumes one of the four shared network slots.
    ready.sort((a, b) => Number(b.waiters.length > 0) - Number(a.waiters.length > 0));
    // Round-robin bounds recurring DB reads even with many restored chats.
    for (const job of ready.slice(0, Math.max(0, 4 - this.inFlight))) {
      this.jobs.delete(promptOwnerKey(job.channel.owner)); this.jobs.set(promptOwnerKey(job.channel.owner), job);
      const commitOnly = job.running;
      if (commitOnly) job.committing = true; else job.running = true;
      this.inFlight++;
      const waiters = job.waiters.splice(0), recover = job.recover, requested = job.requested;
      let owed = job.owed;
      const unreadBefore = job.channel.unreadCauses;
      const pushed = this.push(job.channel.owner);
      // Under push a read is made only when something asked for one; without push, every run reads.
      const cause: CloudPromptReadCause | undefined = owed ? REPAIR_READS[owed] : job.cause ??
        (!requested ? pushed ? "safety" : "poll" : pushed ? undefined : waiters.length ? "sendFollowUp" : "focus");
      if (!commitOnly) { job.recover = false; job.requested = false; job.cause = undefined; job.owed = undefined; job.repairing = !!owed; job.readStartedAt = Date.now(); }
      let read = false;
      const stream = this.stream(job.channel.owner);
      void (async () => {
        try {
          await job.channel.flush();
          if (!job.current()) throw new Error("The cloud account or owner changed.");
          for (const waiter of waiters) waiter.resolve();
          if (!commitOnly && cause) {
            job.refreshing = true;
            const includePayload = owed === "unknown" ? "cursor" : recover;
            // A read already under way (a Stop's confirmation, a Retry) may predate this stream: wait it out, then read.
            while (job.channel.reading) await job.channel.refresh(includePayload, cause).catch(() => {});
            await job.channel.refresh(includePayload, cause);
            // Proof only if the stream it started on is still the live one.
            job.provenStream = stream !== undefined && this.stream(job.channel.owner) === stream ? stream : undefined;
          }
          read = true;
        } catch {
          if (!commitOnly && cause) this.metrics.readFailed();
          // A saved attempt retries the same id. Foreground callers only see a
          // safe owner/storage error; no raw network diagnostic reaches chat.
          for (const waiter of waiters) waiter.reject(new Error("Cloud delivery could not be confirmed. Your saved message has been kept."));
        }
        finally {
          if (commitOnly) job.committing = false; else { job.running = false; job.refreshing = false; job.repairing = false; }
          this.inFlight--;
          // The journal may hold a cancellation still missing its cause that no read is owed for: a new channel's (a
          // relaunch, or a conversation evicted at the bound and opened again), or one a Stop reply settled without
          // proving this Mac's Stop applied. That read is owed as if this run had been it, so a failure retries it.
          if (!commitOnly && !owed && !job.owed && !job.causeSuspended && job.channel.hasSnapshot && job.channel.causeOwed) {
            this.metrics.repair("cause");
            if (this.open(job.channel.owner)) owed = "cause"; else job.causeSuspended = true;
          }
          // A cause read has nothing left to look for once the journal holds no cancellation without one.
          const moot = owed === "cause" && !job.owed && job.channel.hasSnapshot && !job.channel.causeUnread;
          if (!commitOnly && owed && !read && !moot) {
            // Stays owed until a read succeeds, whether or not this Mac still has a pending receipt.
            if (!job.owed || job.owed === "cause" || job.owed !== "unknown" && owed === "unknown") job.owed = owed;
            job.retryMs = Math.min(REPAIR_RETRY_MAX_MS, Math.max(POLL_MS, job.retryMs * 2));
            job.due = Date.now() + job.retryMs;
          } else {
            let backoff = false;
            if (!commitOnly && owed) {
              // A payload read, or a stale one, left a cancellation's cause unread: one payload-free read follows at once.
              // Should it learn no cause either (every page stale), later ones wait as a failed read does.
              const unread = read && !job.owed ? job.channel.unreadCauses : 0;
              backoff = unread > 0 && !!job.causeFollowed && unread >= unreadBefore;
              job.retryMs = backoff ? Math.min(REPAIR_RETRY_MAX_MS, Math.max(POLL_MS, job.retryMs * 2)) : 0;
              job.causeFollowed = unread > 0;
              if (unread > 0) this.repair(job, "cause");
            }
            const due = job.requested || job.owed ? this.followUp(job) : this.parked(job) ? Infinity : Date.now() + POLL_MS;
            job.due = backoff && job.owed ? Math.max(due, Date.now() + job.retryMs) : due;
          }
          if (job.current() && !job.running && !job.committing && !job.channel.pending && !job.owed) this.idle();
          if ([...this.jobs.values()].some(candidate => candidate.current() && !candidate.committing &&
              (!candidate.running && this.wanted(candidate) || candidate.refreshing && candidate.waiters.length)))
            this.schedule(0);
        }
      })();
    }
    if ([...this.jobs.values()].some(job => !job.running && !job.committing && this.wanted(job) && job.due !== Infinity)) this.schedule(POLL_MS);
  }
}
