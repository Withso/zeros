/** Main → renderer: report what the main window's renderer holds, for a new working-set step or the periodic series (A12). */
export const RENDERER_MEMORY_COUNTS_REQUEST_EVENT = "renderer-memory:counts-request";
export const RENDERER_MEMORY_STEP_BYTES = 256 * 1024 * 1024;

export type RendererMemoryReason = "step" | "periodic";
/** The renderer echoes `id` and `step` in its `renderer_memory_report` answer. */
export interface RendererMemoryRequest { id: number; step: number; reason: RendererMemoryReason }

/** Counts and byte totals only: the line carries no names, ids or paths. Only append fields: measurement runs compare
 * `name=value` pairs across builds. */
export const RENDERER_MEMORY_COUNT_FIELDS = [
  "jsHeapBytes", "jsHeapTotalBytes", "v8MallocedBytes", "blinkBytes", "imageCacheBytes",
  "domNodes", "chats", "agentSessions", "residentTranscripts", "messages", "transcriptCacheEntries",
  "transcriptCacheBytes", "terminals", "terminalViews", "editors", "iframes", "canvases", "canvasPixels",
  "hiddenRetainedSurfaces",
  "processPrivateBytes", "processSharedBytes", "processResidentBytes", "scriptCacheBytes",
  "webglContexts", "webgl2Contexts", "canvas2dContexts", "webglContextsCreated",
  "terminalViewsWebgl", "terminalViewsCanvas", "terminalViewsDom",
  "hiddenTerminalViews", "hiddenIframes", "hiddenEditors", "hiddenCanvases",
] as const;
/** What the preload reads synchronously from the renderer process: the native memory `jsHeapBytes` leaves out. */
export const RENDERER_NATIVE_MEMORY_FIELDS = ["jsHeapTotalBytes", "v8MallocedBytes", "blinkBytes", "imageCacheBytes", "scriptCacheBytes"] as const;
/** Electron's asynchronous `process.getProcessMemoryInfo()` for the renderer; macOS reports no resident set (0). */
export const RENDERER_PROCESS_MEMORY_FIELDS = ["processPrivateBytes", "processSharedBytes", "processResidentBytes"] as const;
export type RendererNativeMemory = Record<(typeof RENDERER_NATIVE_MEMORY_FIELDS)[number], number>;
export type RendererProcessMemory = Record<(typeof RENDERER_PROCESS_MEMORY_FIELDS)[number], number>;
export type RendererMemoryCounts = Record<(typeof RENDERER_MEMORY_COUNT_FIELDS)[number], number>;

const MAX_COUNT = 2 ** 53 - 1;
/** The renderer's reply, accepted only as whole non-negative numbers for the known fields. */
export function parseRendererMemoryCounts(value: unknown): RendererMemoryCounts | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some(key => !(RENDERER_MEMORY_COUNT_FIELDS as readonly string[]).includes(key))) return null;
  const counts = {} as RendererMemoryCounts;
  for (const field of RENDERER_MEMORY_COUNT_FIELDS) {
    const count = record[field];
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0 || count > MAX_COUNT) return null;
    counts[field] = count;
  }
  return counts;
}

/** Main's own numbers for the sample, appended after the renderer's counts. */
export interface RendererMemorySample { reason: RendererMemoryReason; peakWorkingSetBytes?: number }

const mb = (bytes: number) => `${Math.round(bytes / 1024 ** 2)}MB`;
function head(stepBytes: number, workingSetBytes: number, footprintBytes: number | undefined): string {
  const footprint = footprintBytes === undefined ? "" : ` footprint=${mb(footprintBytes)}`;
  return `[Zeros rendermem] step=${mb(stepBytes)} workingSet=${mb(workingSetBytes)}${footprint}`;
}
function tail(sample: RendererMemorySample): string {
  const peak = sample.peakWorkingSetBytes === undefined ? "" : ` peakWorkingSet=${mb(sample.peakWorkingSetBytes)}`;
  return `${peak} reason=${sample.reason}`;
}

/** `footprint` is the macOS physical footprint; resident `workingSet` also keeps freed, reusable pages. */
export function rendererMemoryLine(
  stepBytes: number, workingSetBytes: number, counts: RendererMemoryCounts, footprintBytes?: number, sample?: RendererMemorySample,
): string {
  return `${head(stepBytes, workingSetBytes, footprintBytes)} ` +
    RENDERER_MEMORY_COUNT_FIELDS.map(field => `${field}=${field.endsWith("Bytes") ? mb(counts[field]) : counts[field]}`).join(" ") +
    (sample ? tail(sample) : "");
}

/** Main's numbers alone when the renderer did not answer in time (busy, hung or reloading). */
export function rendererMemoryTimeoutLine(
  stepBytes: number, workingSetBytes: number, footprintBytes: number | undefined, sample: RendererMemorySample,
): string {
  return `${head(stepBytes, workingSetBytes, footprintBytes)}${tail(sample)} reply=timeout`;
}
