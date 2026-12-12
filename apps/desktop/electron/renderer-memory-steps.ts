import {
  RENDERER_MEMORY_STEP_BYTES, parseRendererMemoryCounts, rendererMemoryLine, rendererMemoryTimeoutLine,
  type RendererMemoryReason, type RendererMemoryRequest,
} from "../shared/renderer-memory";

const REPLY_TIMEOUT_MS = 10_000;

interface Sample {
  pid: number;
  step: number;
  workingSetBytes: number;
  peakWorkingSetBytes?: number;
  /** The periodic sample's own footprint measurement, undefined when unavailable. Absent: read one when logging. */
  measured?: { footprintBytes?: number };
}
interface Pending extends Sample {
  id: number;
  reason: RendererMemoryReason;
  timer: ReturnType<typeof setTimeout>;
  settle(): void;
}

/** A12: the main window's renderer working set. Each new 256 MB step a renderer process reaches asks that renderer once
 * for its counts; a recreated window is a new process and starts again. `sample` adds the periodic series. At most one
 * request is outstanding, and each is bounded by a reply timeout. */
export class RendererMemorySteps {
  private pid: number | null = null;
  private reported = 0;
  private pending: Pending | null = null;
  private nextId = 1;
  private generation = 0;

  constructor(private readonly deps: {
    request(request: RendererMemoryRequest): void;
    log(line: string): void;
    /** A fresh read of the renderer's footprint, where the platform has one. */
    footprint?(pid: number): Promise<number | undefined>;
    replyTimeoutMs?: number;
  }) {}

  /** Wherever main already reads app metrics: asks only when a new step is reached. */
  observe(pid: number | null, workingSetBytes: number | undefined, peakWorkingSetBytes?: number): void {
    void this.check(pid, workingSetBytes, peakWorkingSetBytes, undefined);
  }

  /** The periodic series: one line per call, as a step when it reached a new one, carrying the caller's footprint
   * measurement (omitted when undefined). Settles once the line is logged, the reply times out, a step supersedes it or
   * `cancel` runs; skipped while another request is outstanding. */
  sample(pid: number | null, workingSetBytes: number | undefined, peakWorkingSetBytes?: number,
    footprintBytes?: number): Promise<void> {
    return this.check(pid, workingSetBytes, peakWorkingSetBytes, { footprintBytes });
  }

  /** Drops the outstanding request and any line still being written; later answers are ignored. */
  cancel(): void {
    this.generation += 1;
    this.clear();
  }

  private check(pid: number | null, workingSetBytes: number | undefined, peakWorkingSetBytes: number | undefined,
    measured: Sample["measured"]): Promise<void> {
    if (pid === null || workingSetBytes === undefined || !Number.isFinite(workingSetBytes)) return Promise.resolve();
    if (pid !== this.pid) { this.pid = pid; this.reported = 0; this.clear(); }
    const step = Math.floor(workingSetBytes / RENDERER_MEMORY_STEP_BYTES);
    const peak = peakWorkingSetBytes !== undefined && Number.isFinite(peakWorkingSetBytes) ? peakWorkingSetBytes : undefined;
    const sample: Sample = { pid, step, workingSetBytes, peakWorkingSetBytes: peak, measured };
    if (step > this.reported) {
      this.reported = step;
      return this.begin("step", sample);
    }
    if (!measured || this.pending) return Promise.resolve();
    return this.begin("periodic", sample);
  }

  private begin(reason: RendererMemoryReason, sample: Sample): Promise<void> {
    this.clear();
    return new Promise(settle => {
      const id = this.nextId++;
      const timer = setTimeout(() => this.expire(id), this.deps.replyTimeoutMs ?? REPLY_TIMEOUT_MS);
      timer.unref?.();
      this.pending = { ...sample, id, reason, timer, settle };
      try { this.deps.request({ id, step: sample.step, reason }); } catch { this.clear(); }
    });
  }

  /** Drops the outstanding request without a line. */
  private clear(): void {
    const pending = this.pending;
    this.pending = null;
    if (pending) { clearTimeout(pending.timer); pending.settle(); }
  }

  private expire(id: number): void {
    const pending = this.pending;
    if (pending?.id !== id) return;
    this.pending = null;
    void this.write(pending, footprint => rendererMemoryTimeoutLine(
      pending.step * RENDERER_MEMORY_STEP_BYTES, pending.workingSetBytes, footprint, pending));
  }

  private async write(pending: Pending, line: (footprint: number | undefined) => string): Promise<void> {
    const generation = this.generation;
    const footprint = pending.measured ? pending.measured.footprintBytes
      : this.deps.footprint ? await this.deps.footprint(pending.pid).catch(() => undefined) : undefined;
    try {
      if (generation === this.generation) this.deps.log(line(footprint));
    } catch { /* Closed log sink. */ } finally { pending.settle(); }
  }

  /** The renderer's answer to the outstanding request; anything else is ignored. */
  report(step: unknown, counts: unknown, id: unknown): boolean {
    const pending = this.pending;
    const parsed = parseRendererMemoryCounts(counts);
    if (!pending || id !== pending.id || step !== pending.step || !parsed) return false;
    this.pending = null;
    clearTimeout(pending.timer);
    void this.write(pending, footprint => rendererMemoryLine(
      pending.step * RENDERER_MEMORY_STEP_BYTES, pending.workingSetBytes, parsed, footprint, pending));
    return true;
  }
}
