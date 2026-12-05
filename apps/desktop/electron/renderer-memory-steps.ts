import { RENDERER_MEMORY_STEP_BYTES, parseRendererMemoryCounts, rendererMemoryLine } from "../shared/renderer-memory";

/** A12: the main window's renderer working set, observed wherever main already reads app metrics. Each new 256 MB step
 * a renderer process reaches asks that renderer once for its counts; a recreated window is a new process and starts
 * again. No timer of its own. */
export class RendererMemorySteps {
  private pid: number | null = null;
  private reported = 0;
  private pending: { step: number; workingSetBytes: number } | null = null;

  constructor(private readonly deps: { request(step: number): void; log(line: string): void }) {}

  observe(pid: number | null, workingSetBytes: number | undefined): void {
    if (pid === null || workingSetBytes === undefined || !Number.isFinite(workingSetBytes)) return;
    if (pid !== this.pid) { this.pid = pid; this.reported = 0; this.pending = null; }
    const step = Math.floor(workingSetBytes / RENDERER_MEMORY_STEP_BYTES);
    if (step <= this.reported) return;
    this.reported = step;
    this.pending = { step, workingSetBytes };
    this.deps.request(step);
  }

  /** The renderer's answer to the pending request; anything else is ignored. */
  report(step: unknown, counts: unknown): boolean {
    const pending = this.pending;
    const parsed = parseRendererMemoryCounts(counts);
    if (!pending || step !== pending.step || !parsed) return false;
    this.pending = null;
    this.deps.log(rendererMemoryLine(pending.step * RENDERER_MEMORY_STEP_BYTES, pending.workingSetBytes, parsed));
    return true;
  }
}
