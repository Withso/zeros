import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  RENDERER_MEMORY_COUNT_FIELDS, RENDERER_MEMORY_STEP_BYTES, rendererMemoryLine, type RendererMemoryCounts, type RendererMemoryRequest,
} from "../../shared/renderer-memory";
import { RendererMemorySteps } from "../renderer-memory-steps";

const MB = 1024 ** 2;
const counts = (overrides: Partial<RendererMemoryCounts> = {}): RendererMemoryCounts =>
  ({ ...Object.fromEntries(RENDERER_MEMORY_COUNT_FIELDS.map(field => [field, 1])), ...overrides }) as RendererMemoryCounts;
function fixture(replyTimeoutMs?: number) {
  const requests: RendererMemoryRequest[] = [], lines: string[] = [];
  const steps = new RendererMemorySteps({ request: request => requests.push(request), log: line => lines.push(line), replyTimeoutMs });
  const answer = (overrides: Partial<RendererMemoryCounts> = {}, request = requests.at(-1)!) =>
    steps.report(request.step, counts(overrides), request.id);
  return { steps, requests, lines, answer };
}
const NEW_FIELDS = "processPrivateBytes=0MB processSharedBytes=0MB processResidentBytes=0MB scriptCacheBytes=0MB " +
  "webglContexts=1 webgl2Contexts=1 canvas2dContexts=1 webglContextsCreated=1 terminalViewsWebgl=1 terminalViewsCanvas=1 " +
  "terminalViewsDom=1 hiddenTerminalViews=1 hiddenIframes=1 hiddenEditors=1 hiddenCanvases=1";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

describe("renderer working-set steps", () => {
  it("asks once for each new 256 MB step a renderer reaches, never on the way down", () => {
    const f = fixture();
    f.steps.observe(10, 200 * MB);
    f.steps.observe(10, 506 * MB);
    f.steps.observe(10, 510 * MB);
    f.steps.observe(10, 300 * MB);
    f.steps.observe(10, 1_034 * MB);
    expect(f.requests.map(request => [request.step, request.reason])).toEqual([[1, "step"], [4, "step"]]);
  });

  it("starts again for a recreated window's new renderer process", () => {
    const f = fixture();
    f.steps.observe(10, 600 * MB);
    f.steps.observe(11, 506 * MB);
    expect(f.requests.map(request => request.step)).toEqual([2, 1]);
  });

  it("ignores a missing renderer or working set", async () => {
    const f = fixture();
    f.steps.observe(null, 900 * MB);
    f.steps.observe(10, undefined);
    await f.steps.sample(null, 900 * MB);
    expect(f.requests).toEqual([]);
  });

  it("logs one closed line for the pending step's answer, with counts and byte totals only", () => {
    const f = fixture();
    f.steps.observe(10, 1_034 * MB, 1_100 * MB);
    expect(f.answer({ jsHeapBytes: 300 * MB, transcriptCacheBytes: 12 * MB, messages: 4_000 })).toBe(true);
    expect(f.lines).toEqual([`[Zeros rendermem] step=${(4 * RENDERER_MEMORY_STEP_BYTES) / MB}MB workingSet=1034MB jsHeapBytes=300MB ` +
      "jsHeapTotalBytes=0MB v8MallocedBytes=0MB blinkBytes=0MB imageCacheBytes=0MB " +
      "domNodes=1 chats=1 agentSessions=1 residentTranscripts=1 messages=4000 transcriptCacheEntries=1 transcriptCacheBytes=12MB " +
      `terminals=1 terminalViews=1 editors=1 iframes=1 canvases=1 canvasPixels=1 hiddenRetainedSurfaces=1 ${NEW_FIELDS} ` +
      "peakWorkingSet=1100MB reason=step"]);
    expect(f.answer()).toBe(false);
  });

  it("adds the renderer's fresh footprint after workingSet, and logs without it when the read fails", async () => {
    const lines: string[] = [], requests: RendererMemoryRequest[] = [];
    const footprint = vi.fn(async (pid: number) => (pid === 10 ? 820 * MB : undefined));
    const steps = new RendererMemorySteps({ request: request => requests.push(request), log: line => lines.push(line), footprint });
    steps.observe(10, 1_267 * MB);
    expect(steps.report(4, counts({ blinkBytes: 30 * MB, canvasPixels: 2_000_000 }), requests[0].id)).toBe(true);
    await vi.waitFor(() => expect(lines).toHaveLength(1));
    expect(footprint).toHaveBeenCalledWith(10);
    expect(lines[0]).toMatch(/^\[Zeros rendermem\] step=1024MB workingSet=1267MB footprint=820MB jsHeapBytes=0MB /);
    expect(lines[0]).toContain(" blinkBytes=30MB ");
    expect(lines[0]).toContain(" canvasPixels=2000000 ");

    footprint.mockRejectedValueOnce(new Error("top failed"));
    steps.observe(10, 1_300 * MB + RENDERER_MEMORY_STEP_BYTES);
    expect(steps.report(6, counts(), requests[1].id)).toBe(true);
    await vi.waitFor(() => expect(lines).toHaveLength(2));
    expect(lines[1]).toMatch(/workingSet=\d+MB jsHeapBytes=/);
  });

  it("rejects an unrequested step or id and anything but whole counts for the known fields", () => {
    const f = fixture();
    expect(f.steps.report(1, counts(), 1)).toBe(false);
    f.steps.observe(10, 600 * MB);
    const { id } = f.requests[0];
    expect(f.steps.report(3, counts(), id)).toBe(false);
    expect(f.steps.report(2, counts(), id + 1)).toBe(false);
    expect(f.steps.report(2, counts(), undefined)).toBe(false);
    expect(f.steps.report(2, { ...counts(), path: "/Users/me/secret" }, id)).toBe(false);
    expect(f.steps.report(2, counts({ chats: "/Users/me" as unknown as number }), id)).toBe(false);
    expect(f.steps.report(2, counts({ chats: -1 }), id)).toBe(false);
    expect(f.steps.report(2, counts({ chats: 1.5 }), id)).toBe(false);
    expect(f.lines).toEqual([]);
    expect(f.steps.report(2, counts(), id)).toBe(true);
  });
});

describe("renderer periodic samples", () => {
  it("asks for a periodic line at the current step and settles once it is logged", async () => {
    const f = fixture();
    f.steps.observe(10, 600 * MB);
    f.answer();
    let settled = false;
    const sample = f.steps.sample(10, 620 * MB, 700 * MB).then(() => { settled = true; });
    expect(f.requests.at(-1)).toMatchObject({ step: 2, reason: "periodic" });
    expect(f.requests.at(-1)!.id).not.toBe(f.requests[0].id);
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(f.answer({ webglContexts: 2 })).toBe(true);
    await sample;
    expect(f.lines[1]).toMatch(/^\[Zeros rendermem\] step=512MB workingSet=620MB jsHeapBytes=0MB /);
    expect(f.lines[1]).toContain(" webglContexts=2 ");
    expect(f.lines[1]).toMatch(/ peakWorkingSet=700MB reason=periodic$/);
  });

  it("reports a sample that reaches a new step once, as a step", async () => {
    const f = fixture();
    const sample = f.steps.sample(10, 600 * MB);
    expect(f.requests).toEqual([expect.objectContaining({ step: 2, reason: "step" })]);
    f.answer();
    await sample;
    f.steps.observe(10, 610 * MB);
    expect(f.requests).toHaveLength(1);
    expect(f.lines[0]).toMatch(/ reason=step$/);
  });

  it("never overlaps a pending request; a step supersedes a pending periodic request", async () => {
    const f = fixture();
    f.steps.observe(10, 300 * MB);
    const skipped = f.steps.sample(10, 300 * MB);
    await skipped;
    expect(f.requests).toHaveLength(1);
    f.answer();

    const periodic = f.steps.sample(10, 300 * MB);
    const stale = f.requests.at(-1)!;
    f.steps.observe(10, 520 * MB);
    await periodic;
    expect(f.requests.at(-1)).toMatchObject({ step: 2, reason: "step" });
    expect(f.steps.report(stale.step, counts(), stale.id)).toBe(false);
    expect(f.answer()).toBe(true);
    expect(f.lines.map(line => line.match(/reason=(\w+)$/)?.[1])).toEqual(["step", "step"]);
  });

  it("logs main's own numbers with reply=timeout when the renderer does not answer in time, then accepts no late answer", async () => {
    const f = fixture(10_000);
    f.steps.observe(10, 300 * MB);
    f.answer();
    let settled = false;
    const sample = f.steps.sample(10, 310 * MB, 320 * MB).then(() => { settled = true; });
    const late = f.requests.at(-1)!;
    await vi.advanceTimersByTimeAsync(9_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await sample;
    expect(f.lines[1]).toBe("[Zeros rendermem] step=256MB workingSet=310MB peakWorkingSet=320MB reason=periodic reply=timeout");
    expect(f.steps.report(late.step, counts(), late.id)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears its reply timer once answered", async () => {
    const f = fixture();
    const sample = f.steps.sample(10, 300 * MB);
    expect(vi.getTimerCount()).toBe(1);
    f.answer();
    await sample;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("logs the sample's own footprint measurement, omits it when unavailable, and never reads another", async () => {
    const lines: string[] = [], requests: RendererMemoryRequest[] = [];
    const footprint = vi.fn(async () => 999 * MB);
    const steps = new RendererMemorySteps({ request: request => requests.push(request), log: line => lines.push(line), footprint });
    const measured = steps.sample(10, 300 * MB, undefined, 120 * MB);
    steps.report(1, counts(), requests[0].id);
    await measured;
    const unavailable = steps.sample(10, 300 * MB, undefined, undefined);
    await vi.advanceTimersByTimeAsync(10_000);
    await unavailable;
    expect(footprint).not.toHaveBeenCalled();
    expect(lines[0]).toMatch(/^\[Zeros rendermem\] step=256MB workingSet=300MB footprint=120MB jsHeapBytes=/);
    expect(lines[1]).toBe("[Zeros rendermem] step=256MB workingSet=300MB reason=periodic reply=timeout");
  });

  it("cancels the outstanding request and any line still being written", async () => {
    let finishFootprint!: (bytes: number) => void;
    const lines: string[] = [], requests: RendererMemoryRequest[] = [];
    const steps = new RendererMemorySteps({ request: request => requests.push(request), log: line => lines.push(line),
      footprint: () => new Promise<number>(resolve => { finishFootprint = resolve; }) });
    steps.observe(10, 300 * MB);
    expect(steps.report(1, counts(), requests[0].id)).toBe(true);
    const sample = steps.sample(10, 300 * MB, undefined, 100 * MB);
    steps.cancel();
    await sample;
    expect(vi.getTimerCount()).toBe(0);
    finishFootprint(100 * MB);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(steps.report(1, counts(), requests[1].id)).toBe(false);
    expect(lines).toEqual([]);
  });
});

describe("rendermem line", () => {
  it("stays under 1,000 bytes with large values", () => {
    const big = counts(Object.fromEntries(RENDERER_MEMORY_COUNT_FIELDS.map(field =>
      [field, field.endsWith("Bytes") ? 64 * 1024 ** 3 : 9_999_999])) as Partial<RendererMemoryCounts>);
    const line = rendererMemoryLine(64 * 1024 ** 3, 64 * 1024 ** 3, big, 64 * 1024 ** 3, { reason: "periodic", peakWorkingSetBytes: 64 * 1024 ** 3 });
    expect(Buffer.byteLength(line)).toBeLessThan(1_000);
  });
});
