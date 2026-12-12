import { EventEmitter } from "node:events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RENDERER_MEMORY_COUNT_FIELDS, RENDERER_MEMORY_COUNTS_REQUEST_EVENT } from "../../../../shared/renderer-memory";

const native = vi.hoisted(() => ({ exec: vi.fn(), metrics: vi.fn(), emit: vi.fn(), window: null as unknown }));
vi.mock("node:child_process", async (original) => ({ ...await original<typeof import("node:child_process")>(), execFile: native.exec }));
vi.mock("electron", () => ({
  app: { getAppMetrics: native.metrics, getName: () => "Zeros", getVersion: () => "1.0.0" },
  powerMonitor: { getCurrentThermalState: () => "nominal", isOnBatteryPower: () => false },
}));
vi.mock("../../../sidecar", () => ({ getEnginePid: () => 300, currentPort: () => 24000 }));
vi.mock("../logs", () => ({ scrubbedRecentTail: () => "" }));
vi.mock("../../events", () => ({ emitEvent: native.emit, getMainWindow: () => native.window }));

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const memoryInfo = Object.getOwnPropertyDescriptor(process, "getProcessMemoryInfo");
beforeEach(() => {
  vi.resetModules(); vi.useFakeTimers();
  Object.defineProperty(process, "platform", { configurable: true, value: "darwin" });
  Object.defineProperty(process, "getProcessMemoryInfo", { configurable: true, value: async () => ({ private: 180 * 1024, shared: 90 * 1024 }) });
  native.emit.mockReset();
  native.metrics.mockReset().mockReturnValue([
    { pid: process.pid, type: "Browser", memory: { workingSetSize: 300 * 1024, peakWorkingSetSize: 320 * 1024 } },
    { pid: 200, type: "Tab", memory: { workingSetSize: 300 * 1024, peakWorkingSetSize: 400 * 1024 } },
    { pid: 201, type: "GPU", memory: { workingSetSize: 100 * 1024, peakWorkingSetSize: 150 * 1024 } },
  ]);
  native.exec.mockReset().mockImplementation((file: string, _args: string[], options: unknown, callback: (error: null, stdout: string, stderr: string) => void) => {
    delete (options as { env?: unknown }).env;
    const output = file.endsWith("top") ? `PID MEM\n${process.pid} 200M\n200 700M\n201 60M\n` : "";
    void Promise.resolve().then(() => callback(null, output, ""));
    return { pid: 999 };
  });
});
afterEach(() => {
  vi.clearAllTimers(); vi.useRealTimers();
  Object.defineProperty(process, "platform", platform);
  if (memoryInfo) Object.defineProperty(process, "getProcessMemoryInfo", memoryInfo);
  else delete (process as { getProcessMemoryInfo?: unknown }).getProcessMemoryInfo;
});

it("logs procmem and asks the main window's renderer for a periodic rendermem line every five minutes, without a window in front", async () => {
  const metrics = await import("../process-metrics");
  const { rendererProcessOwners } = await import("../../../renderer-process-owners");
  const contents = Object.assign(new EventEmitter(), { isDestroyed: () => false, getOSProcessId: () => 200, mainFrame: {} });
  rendererProcessOwners.track(contents, "Main window");
  native.window = { webContents: contents };
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const stop = metrics.startMemorySeriesLogging();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    const lines = () => log.mock.calls.map(([line]) => String(line));
    expect(lines().filter(line => line.startsWith("[Zeros procmem] "))).toEqual([
      "[Zeros procmem] total=700MB Browser=1/300MB Tab=1/300MB GPU=1/100MB peak.Browser=320MB peak.Tab=400MB peak.GPU=150MB " +
      "footprint=960MB footprint.Browser=200MB footprint.Tab=700MB footprint.GPU=60MB mainPrivate=180MB mainShared=90MB reason=periodic",
    ]);
    // The first sample reaches the renderer's 256 MB step; later ones are periodic.
    expect(native.emit).toHaveBeenCalledWith(RENDERER_MEMORY_COUNTS_REQUEST_EVENT, expect.objectContaining({ step: 1, reason: "step" }));
    const answer = () => {
      const request = native.emit.mock.calls.at(-1)![1] as { id: number; step: number };
      const counts = Object.fromEntries(RENDERER_MEMORY_COUNT_FIELDS.map(field => [field, 0]));
      return metrics.rendererMemoryReport({ ...request, counts }, { sender: contents, senderFrame: contents.mainFrame } as never);
    };
    expect(answer()).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(lines().filter(line => line.startsWith("[Zeros rendermem] "))).toEqual([expect.stringMatching(
      /^\[Zeros rendermem\] step=256MB workingSet=300MB footprint=700MB .* peakWorkingSet=400MB reason=step$/)]);

    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(native.emit).toHaveBeenLastCalledWith(RENDERER_MEMORY_COUNTS_REQUEST_EVENT, expect.objectContaining({ step: 1, reason: "periodic" }));
    // An unanswered request is bounded; the series keeps its cadence.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(lines().at(-1)).toBe("[Zeros rendermem] step=256MB workingSet=300MB footprint=700MB peakWorkingSet=400MB reason=periodic reply=timeout");
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(native.emit).toHaveBeenCalledTimes(3);
    expect(lines().filter(line => line.startsWith("[Zeros procmem] "))).toHaveLength(3);

    // Quit during the third tick: only its bounded reply wait remains, and nothing is scheduled after it.
    stop();
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(native.emit).toHaveBeenCalledTimes(3);
    expect(lines().filter(line => line.startsWith("[Zeros procmem] "))).toHaveLength(3);
  } finally { log.mockRestore(); contents.emit("destroyed"); native.window = null; }
});

it("logs procmem but asks no renderer when the main window has none", async () => {
  const metrics = await import("../process-metrics");
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const stop = metrics.startMemorySeriesLogging();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(native.emit).not.toHaveBeenCalled();
    expect(log.mock.calls.filter(([line]) => String(line).startsWith("[Zeros procmem] "))).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(1);
    stop();
  } finally { log.mockRestore(); }
});

it("spends no process or timer before the series starts", async () => {
  await import("../process-metrics");
  await vi.advanceTimersByTimeAsync(60 * 60_000);
  expect(native.exec).not.toHaveBeenCalled();
  expect(native.emit).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});
