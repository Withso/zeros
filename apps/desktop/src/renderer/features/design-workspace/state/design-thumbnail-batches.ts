import type { DesignPreviewReply } from "@zeros/protocol/design-capture";

/** Frames pictured together: one engine batch shares one directory, theme,
 * color scheme and picture size. */
export interface DesignThumbnailGroup {
  readonly workspaceId: string;
  readonly directoryId: string;
  readonly theme: string | null;
  readonly colorScheme: "light" | "dark";
  readonly maxDimension: number;
}
export interface DesignThumbnailFrame {
  readonly file: string;
  readonly sourceVersion: string;
}
export interface DesignThumbnailBatchReply {
  readonly pictures: ReadonlyArray<DesignThumbnailFrame & { width: number; height: number; data: string }>;
  readonly stale: readonly DesignThumbnailFrame[];
  readonly failed: ReadonlyArray<{ file: string; error: string }>;
  /** Left out to keep the reply within one bridge frame: ask again. */
  readonly deferred?: readonly DesignThumbnailFrame[];
}
export type DesignThumbnailBatchRender = (
  group: DesignThumbnailGroup,
  frames: readonly DesignThumbnailFrame[],
  signal: AbortSignal,
) => Promise<DesignThumbnailBatchReply>;

/** Takes a request back while nothing draws it. */
export interface DesignPreviewRecall {
  readonly signal: AbortSignal;
  /** False once the frame is wanted again. */
  stands(): boolean;
}

/** Replies without one answered frame before a deferred frame fails over to
 * the next picture route. */
const MAX_DEFERRALS = 4;

interface Entry {
  readonly frame: DesignThumbnailFrame;
  readonly signal?: AbortSignal;
  readonly resolve: (reply: DesignPreviewReply) => void;
  readonly reject: (error: unknown) => void;
  readonly recall?: DesignPreviewRecall;
  settled: boolean;
  deferrals: number;
  release(): void;
}
interface Batch {
  readonly key: string;
  readonly group: DesignThumbnailGroup;
  readonly entries: Entry[];
  /** The batching window has passed (or the batch is full): it may leave. */
  ready: boolean;
}
/** A batch at the engine. */
interface Flight {
  readonly workspaceId: string;
  readonly entries: readonly Entry[];
  readonly controller: AbortController;
}

/** Coalesces one-frame picture requests into engine batches: requests that
 * arrive within a short window (or fill a batch) are rendered together, and
 * each caller receives exactly its own frame's answer. A workspace keeps as
 * many batches at the engine as it runs at once (one composes while another
 * captures) while the next fills. A caller that cancels is answered at once; a batch whose callers
 * have all cancelled is aborted; a frame appears once per batch. A caller can also take its
 * request back (`recall`): that counts until its batch is the oldest at the engine. */
export class DesignThumbnailBatches {
  /** Waiting batches in arrival order. */
  private readonly waiting: Batch[] = [];
  /** Batches at the engine, oldest first. */
  private readonly flushing = new Set<Flight>();
  /** Batches at the engine per workspace. */
  private readonly busy = new Map<string, number>();

  constructor(private readonly render: DesignThumbnailBatchRender, private readonly options: {
    maxItems?: number;
    /** Batches one workspace's engine runs at once (default one). */
    inFlight?: number;
    windowMs?: number;
    setTimer?: (callback: () => void, ms: number) => unknown;
  } = {}) {}

  private get maxItems() { return Math.max(1, this.options.maxItems ?? 64); }

  request(group: DesignThumbnailGroup, frame: DesignThumbnailFrame, signal?: AbortSignal, recall?: DesignPreviewRecall): Promise<DesignPreviewReply> {
    if (signal?.aborted) return Promise.reject(signal.reason ?? new Error("Design thumbnail request cancelled."));
    if (recall?.signal.aborted) return Promise.reject(recall.signal.reason);
    const key = JSON.stringify([group.workspaceId, group.directoryId, group.theme, group.colorScheme, group.maxDimension]);
    return new Promise<DesignPreviewReply>((resolve, reject) => {
      const entry: Entry = {
        frame, signal, recall, settled: false, deferrals: 0,
        resolve: (reply) => { if (!entry.settled) { entry.settled = true; entry.release(); resolve(reply); } },
        reject: (error) => { if (!entry.settled) { entry.settled = true; entry.release(); reject(error); } },
        release: () => {
          signal?.removeEventListener("abort", aborted);
          recall?.signal.removeEventListener("abort", recalled);
        },
      };
      const aborted = () => entry.reject(signal!.reason ?? new Error("Design thumbnail request cancelled."));
      const recalled = () => this.takeBack(entry);
      signal?.addEventListener("abort", aborted, { once: true });
      recall?.signal.addEventListener("abort", recalled, { once: true });
      let batch: Batch | undefined;
      for (let index = this.waiting.length - 1; index >= 0 && !batch; index--)
        if (this.waiting[index]!.key === key) batch = this.waiting[index];
      if (!batch || this.open(batch) >= this.maxItems ||
        batch.entries.some((other) => !other.settled && other.frame.file === frame.file)) {
        batch = { key, group, entries: [], ready: false };
        this.waiting.push(batch);
        const opened = batch;
        (this.options.setTimer ?? ((callback, ms) => setTimeout(callback, ms)))(() => { opened.ready = true; this.pump(group.workspaceId); },
          this.options.windowMs ?? 8);
      }
      batch.entries.push(entry);
      if (this.open(batch) >= this.maxItems) { batch.ready = true; this.pump(group.workspaceId); }
    });
  }

  private open(batch: Batch): number {
    return batch.entries.reduce((sum, entry) => sum + (entry.settled ? 0 : 1), 0);
  }

  private takeBack(entry: Entry): void {
    const waiting = this.waiting.find((batch) => batch.entries.includes(entry));
    if (waiting) {
      entry.reject(entry.recall!.signal.reason);
      waiting.entries.splice(waiting.entries.indexOf(entry), 1);
      // An emptied batch gives up its place in the line.
      if (!this.open(waiting)) this.waiting.splice(this.waiting.indexOf(waiting), 1);
      return;
    }
    // The engine captures one batch after the other. The oldest one may be
    // nearly done; a later one stands in line before what is wanted now, or
    // has just begun while the oldest is stored.
    const flight = [...this.flushing].find((other) => other.entries.includes(entry));
    if (!flight || !flight.entries.every((other) => other.settled || (other.recall?.signal.aborted && other.recall.stands()))) return;
    if ([...this.flushing].find((other) => other.workspaceId === flight.workspaceId) === flight) return;
    for (const other of flight.entries) other.reject(other.recall?.signal.reason);
    flight.controller.abort(new Error("Design thumbnail batch taken back."));
  }

  /** Requests and batches still waiting on the engine. */
  usage() {
    return { waiting: this.waiting.reduce((sum, batch) => sum + batch.entries.length, 0), batches: this.flushing.size };
  }

  /** Sends the workspace's oldest batches while its engine has room. A full one
   * doesn't overtake an older one that is a few milliseconds from leaving. */
  private pump(workspaceId: string): void {
    if ((this.busy.get(workspaceId) ?? 0) >= Math.max(1, this.options.inFlight ?? 1)) return;
    const index = this.waiting.findIndex((batch) => batch.group.workspaceId === workspaceId);
    if (index < 0 || !this.waiting[index]!.ready) return;
    const [batch] = this.waiting.splice(index, 1);
    const entries = batch!.entries.filter((entry) => !entry.settled);
    if (!entries.length) { this.pump(workspaceId); return; }
    this.busy.set(workspaceId, (this.busy.get(workspaceId) ?? 0) + 1);
    const controller = new AbortController();
    const flight: Flight = { workspaceId, entries, controller };
    this.flushing.add(flight);
    // Every caller cancelled: nothing awaits this batch's pictures.
    const abandon = () => { if (entries.every((entry) => entry.settled)) controller.abort(new Error("Design thumbnail batch abandoned.")); };
    for (const entry of entries) entry.signal?.addEventListener("abort", abandon, { once: true });
    const group = batch!.group;
    void this.render(group, entries.map((entry) => entry.frame), controller.signal).then((reply) => {
      const pictures = new Map(reply.pictures.map((picture) => [picture.file, picture]));
      const stale = new Map(reply.stale.map((frame) => [frame.file, frame]));
      const failed = new Map(reply.failed.map((frame) => [frame.file, frame]));
      const deferred = new Set((reply.deferred ?? []).map((frame) => frame.file));
      const progressed = reply.pictures.length + reply.stale.length + reply.failed.length > 0;
      const again: Entry[] = [];
      for (const entry of entries) {
        const picture = pictures.get(entry.frame.file);
        const moved = stale.get(entry.frame.file);
        if (picture && picture.sourceVersion === entry.frame.sourceVersion) {
          entry.resolve({ sourceVersion: picture.sourceVersion, theme: group.theme, mimeType: "image/png",
            width: picture.width, height: picture.height, data: picture.data });
        } else if (moved) entry.resolve({ stale: true, sourceVersion: moved.sourceVersion });
        // Nothing takes back what waits again after its recall.
        else if (deferred.has(entry.frame.file) && entry.recall?.signal.aborted && entry.recall.stands()) entry.reject(entry.recall.signal.reason);
        else if (deferred.has(entry.frame.file) && (progressed || ++entry.deferrals < MAX_DEFERRALS)) again.push(entry);
        else if (deferred.has(entry.frame.file)) entry.reject(new Error("Design thumbnail batch kept deferring this frame."));
        else entry.reject(new Error(failed.get(entry.frame.file)?.error ?? "Design thumbnail batch did not picture this frame."));
      }
      // The engine fits each reply's first picture, so deferred frames leave
      // first, in order, and every ask pictures at least one of them.
      if (again.some((entry) => !entry.settled)) this.waiting.unshift({ key: batch!.key, group, entries: again, ready: true });
    }, (error: unknown) => {
      for (const entry of entries) entry.reject(error);
    }).finally(() => {
      this.flushing.delete(flight);
      for (const entry of entries) entry.signal?.removeEventListener("abort", abandon);
      const remaining = (this.busy.get(workspaceId) ?? 1) - 1;
      if (remaining > 0) this.busy.set(workspaceId, remaining);
      else this.busy.delete(workspaceId);
      this.pump(workspaceId);
    });
    // Fill another slot when the engine runs more than one batch.
    this.pump(workspaceId);
  }
}
