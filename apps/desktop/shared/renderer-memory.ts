/** Main → renderer: the main window's renderer crossed a working-set step; report what it holds (A12). */
export const RENDERER_MEMORY_COUNTS_REQUEST_EVENT = "renderer-memory:counts-request";
export const RENDERER_MEMORY_STEP_BYTES = 256 * 1024 * 1024;

/** Counts and byte totals only: the line carries no names, ids or paths. */
export const RENDERER_MEMORY_COUNT_FIELDS = [
  "jsHeapBytes", "domNodes", "chats", "agentSessions", "residentTranscripts", "messages", "transcriptCacheEntries",
  "transcriptCacheBytes", "terminals", "terminalViews", "editors", "iframes", "hiddenRetainedSurfaces",
] as const;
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

const mb = (bytes: number) => `${Math.round(bytes / 1024 ** 2)}MB`;
export function rendererMemoryLine(stepBytes: number, workingSetBytes: number, counts: RendererMemoryCounts): string {
  return `[Zeros rendermem] step=${mb(stepBytes)} workingSet=${mb(workingSetBytes)} ` +
    RENDERER_MEMORY_COUNT_FIELDS.map(field => `${field}=${field.endsWith("Bytes") ? mb(counts[field]) : counts[field]}`).join(" ");
}
