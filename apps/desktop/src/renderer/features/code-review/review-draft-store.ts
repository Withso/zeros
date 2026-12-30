import type { ReviewDraftPersistence } from "./review-draft-persistence";

export interface ReviewDraftSnapshot {
  body: string;
  busy: boolean;
  error: string | null;
}
interface DraftRecord {
  key: string;
  snapshot: ReviewDraftSnapshot;
  listeners: Set<() => void>;
  requestBody?: string;
  requestId?: string;
  focusRequested?: boolean;
  open?: boolean;
}
const EMPTY_DRAFT: ReviewDraftSnapshot = Object.freeze({
  body: "",
  busy: false,
  error: null,
});

/** Bounded drafts survive Pierre/CodeMirror virtual slot remounts. With
 *  persistence, unsent text also survives a restart until it is sent or
 *  cancelled. */
export class ReviewDraftStore {
  private readonly records = new Map<string, DraftRecord>();
  private readonly finishListeners = new Set<(key: string, submitted: boolean) => void>();
  constructor(
    private readonly maxEntries = 128,
    private readonly persistence?: ReviewDraftPersistence,
  ) {}
  get size(): number {
    return this.records.size;
  }

  getSnapshot = (key: string): ReviewDraftSnapshot => {
    const record = this.records.get(key);
    if (record) return record.snapshot;
    if (!this.persistence?.get(key)) return EMPTY_DRAFT;
    return this.record(key).snapshot;
  };

  subscribe = (key: string, listener: () => void): (() => void) => {
    const record = this.record(key);
    record.listeners.add(listener);
    return () => {
      record.listeners.delete(listener);
      this.prune();
    };
  };

  hasDraft = (key: string): boolean => {
    const { body, busy, error } = this.getSnapshot(key);
    return !!body || busy || !!error;
  };

  isOpen(key: string): boolean {
    return this.records.get(key)?.open === true || this.hasDraft(key);
  }

  onFinish(listener: (key: string, submitted: boolean) => void): () => void {
    this.finishListeners.add(listener);
    return () => this.finishListeners.delete(listener);
  }

  setBody(key: string, body: string): void {
    const record = this.record(key);
    if (record.snapshot.body === body) return;
    this.publish(record, { ...record.snapshot, body, error: null });
  }

  /** Cancel drops the text, here and on disk. */
  discard(key: string): void {
    const record = this.records.get(key);
    if (record?.snapshot.busy) return;
    if (record) {
      record.open = false;
      this.publish(record, EMPTY_DRAFT);
    } else this.persistence?.set(key, "");
    for (const listener of this.finishListeners) listener(key, false);
  }

  requestFocus(key: string): void {
    const record = this.record(key);
    record.open = true;
    record.focusRequested = true;
  }
  takeFocus(key: string): boolean {
    const record = this.record(key);
    const requested = record.focusRequested;
    record.focusRequested = false;
    return requested === true;
  }

  async submit(
    key: string,
    execute: (body: string, requestId: string) => Promise<void>,
  ): Promise<"submitted" | "retained" | "busy" | "empty" | "error"> {
    const record = this.record(key);
    if (record.snapshot.busy) return "busy";
    const original = record.snapshot.body;
    const body = original.trim();
    if (!body) return "empty";
    if (record.requestBody !== body || !record.requestId) {
      record.requestBody = body;
      record.requestId = crypto.randomUUID();
    }
    this.publish(record, { ...record.snapshot, busy: true, error: null });
    try {
      await execute(body, record.requestId);
      const retained = record.snapshot.body !== original;
      record.open = retained;
      record.requestId = undefined;
      record.requestBody = undefined;
      this.publish(record, {
        body: retained ? record.snapshot.body : "",
        busy: false,
        error: null,
      });
      for (const listener of this.finishListeners) listener(key, true);
      return retained ? "retained" : "submitted";
    } catch (error) {
      this.publish(record, {
        ...record.snapshot,
        busy: false,
        error: error instanceof Error ? error.message : String(error),
      });
      return "error";
    } finally {
      this.prune();
    }
  }

  private record(key: string): DraftRecord {
    let record = this.records.get(key);
    if (!record) {
      const body = this.persistence?.get(key);
      record = {
        key,
        snapshot: body ? { ...EMPTY_DRAFT, body } : EMPTY_DRAFT,
        listeners: new Set(),
      };
    }
    this.records.delete(key);
    this.records.set(key, record);
    this.prune(key);
    return record;
  }
  private publish(record: DraftRecord, snapshot: ReviewDraftSnapshot): void {
    if (record.snapshot.body !== snapshot.body)
      this.persistence?.set(record.key, snapshot.body);
    record.snapshot = snapshot;
    for (const listener of record.listeners) listener();
  }
  private prune(protectedKey?: string): void {
    for (const [key, record] of this.records) {
      if (this.records.size <= this.maxEntries) break;
      if (
        key !== protectedKey &&
        !record.snapshot.busy &&
        record.listeners.size === 0
      )
        this.records.delete(key);
    }
  }
}
