import { describe, expect, it } from "vitest";
import { RENDERER_MEMORY_COUNT_FIELDS, RENDERER_MEMORY_STEP_BYTES, type RendererMemoryCounts } from "../../shared/renderer-memory";
import { RendererMemorySteps } from "../renderer-memory-steps";

const MB = 1024 ** 2;
const counts = (overrides: Partial<RendererMemoryCounts> = {}): RendererMemoryCounts =>
  ({ ...Object.fromEntries(RENDERER_MEMORY_COUNT_FIELDS.map(field => [field, 1])), ...overrides }) as RendererMemoryCounts;
function fixture() {
  const requests: number[] = [], lines: string[] = [];
  const steps = new RendererMemorySteps({ request: step => requests.push(step), log: line => lines.push(line) });
  return { steps, requests, lines };
}

describe("renderer working-set steps", () => {
  it("asks once for each new 256 MB step a renderer reaches, never on the way down", () => {
    const f = fixture();
    f.steps.observe(10, 200 * MB);
    f.steps.observe(10, 506 * MB);
    f.steps.observe(10, 510 * MB);
    f.steps.observe(10, 300 * MB);
    f.steps.observe(10, 1_034 * MB);
    expect(f.requests).toEqual([1, 4]);
  });

  it("starts again for a recreated window's new renderer process", () => {
    const f = fixture();
    f.steps.observe(10, 600 * MB);
    f.steps.observe(11, 506 * MB);
    expect(f.requests).toEqual([2, 1]);
  });

  it("ignores a missing renderer or working set", () => {
    const f = fixture();
    f.steps.observe(null, 900 * MB);
    f.steps.observe(10, undefined);
    expect(f.requests).toEqual([]);
  });

  it("logs one closed line for the pending step's answer, with counts and byte totals only", () => {
    const f = fixture();
    f.steps.observe(10, 1_034 * MB);
    expect(f.steps.report(4, counts({ jsHeapBytes: 300 * MB, transcriptCacheBytes: 12 * MB, messages: 4_000 }))).toBe(true);
    expect(f.lines).toEqual([`[Zeros rendermem] step=${(4 * RENDERER_MEMORY_STEP_BYTES) / MB}MB workingSet=1034MB jsHeapBytes=300MB ` +
      "domNodes=1 chats=1 agentSessions=1 residentTranscripts=1 messages=4000 transcriptCacheEntries=1 transcriptCacheBytes=12MB " +
      "terminals=1 terminalViews=1 editors=1 iframes=1 hiddenRetainedSurfaces=1"]);
    expect(f.steps.report(4, counts())).toBe(false);
  });

  it("rejects an unrequested step and anything but whole counts for the known fields", () => {
    const f = fixture();
    expect(f.steps.report(1, counts())).toBe(false);
    f.steps.observe(10, 600 * MB);
    expect(f.steps.report(3, counts())).toBe(false);
    expect(f.steps.report(2, { ...counts(), path: "/Users/me/secret" })).toBe(false);
    expect(f.steps.report(2, counts({ chats: "/Users/me" as unknown as number }))).toBe(false);
    expect(f.steps.report(2, counts({ chats: -1 }))).toBe(false);
    expect(f.steps.report(2, counts({ chats: 1.5 }))).toBe(false);
    expect(f.lines).toEqual([]);
    expect(f.steps.report(2, counts())).toBe(true);
  });
});
