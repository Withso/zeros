import {
  RENDERER_MEMORY_STEP_BYTES, parseRendererMemoryCounts, rendererMemoryLine, rendererMemoryTimeoutLine,
  type RendererMemoryReason, type RendererMemoryRequest,
} from "../shared/renderer-memory";

const REPLY_TIMEOUT_MS = 10_000;

interface Pending {
  id: number;
  pid: number;
  step: number;
  reason: RendererMemoryReason;
  workingSetBytes: number;
  peakWorkingSetBytes?: number;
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

  constructor(private readonly deps: {
    request(request: RendererMemoryRequest): void;
    log(line: string): void;
    /** A fresh read of the renderer's footprint, where the platform has one. */
    footprint?(pid: number): Promise<number | undefined>;
    replyTimeoutMs?: number;
  }) {}

  /** Wherever main already reads app metrics: asks only when a new step is reached. */
  observe(pid: number | null, workingSetBytes: number | undefined, peakWorkingSetBytes?: number): void {
    void this.check(pid, workingSetBytes, peakWorkingSetBytes, false);
  }

  /** The periodic series: one line per call, as a step when it reached a new one. Settles once the line is logged, the
   * reply times out or a step supersedes it; skipped while another request is outstanding. */
  sample(pid: number | null, workingSetBytes: number | undefined, peakWorkingSetBytes?: number): Promise<void> {
    return this.check(pid, workingSetBytes, peakWorkingSetBytes, true);
  }

  private check(pid: number | null, workingSetBytes: number | undefined, peakWorkingSetBytes: number | undefined,
    periodic: boolean): Promise<void> {
    if (pid === null || workingSetBytes === undefined || !Number.isFinite(workingSetBytes)) return Promise.resolve();
    if (pid !== this.pid) { this.pid = pid; this.reported = 0; this.clear(); }
    const step = Math.floor(workingSetBytes / RENDERER_MEMORY_STEP_BYTES);
    const peak = peakWorkingSetBytes !== undefined && Number.isFinite(peakWorkingSetBytes) ? peakWorkingSetBytes : undefined;
    if (step > this.reported) {
      this.reported = step;
      return this.begin("step", pid, step, workingSetBytes, peak);
    }
    if (!periodic || this.pending) return Promise.resolve();
    return this.begin("periodic", pid, step, workingSetBytes, peak);
  }

  private begin(reason: RendererMemoryReason, pid: number, step: number, workingSetBytes: number,
    peakWorkingSetBytes: number | undefined): Promise<void> {
    this.clear();
    return new Promise(settle => {
      const id = this.nextId++;
      const timer = setTimeout(() => this.expire(id), this.deps.replyTimeoutMs ?? REPLY_TIMEOUT_MS);
      timer.unref?.();
      this.pending = { id, pid, step, reason, workingSetBytes, peakWorkingSetBytes, timer, settle };
      try { this.deps.request({ id, step, reason }); } catch { this.clear(); }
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
    const footprint = this.deps.footprint ? await this.deps.footprint(pending.pid).catch(() => undefined) : undefined;
    try { this.deps.log(line(footprint)); } catch { /* Closed log sink. */ } finally { pending.settle(); }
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
