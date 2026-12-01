export function retryableCloudStatus(status: unknown): boolean {
  return typeof status === "number" && ([408, 425, 429].includes(status) || status >= 500 && status < 600);
}

export class CloudResponseBodyError extends Error {}

export function retryableCloudRequest(error: unknown): boolean {
  return retryableCloudStatus((error as { status?: unknown } | null)?.status) ||
    error instanceof CloudResponseBodyError || isFetchNetworkError(error) || error instanceof DOMException &&
      ["AbortError", "NetworkError", "TimeoutError"].includes(error.name);
}

// Fetch reports network failures as TypeErrors with engine-specific messages.
export function isFetchNetworkError(error: unknown): boolean {
  return error instanceof TypeError &&
    ["Failed to fetch", "fetch failed", "NetworkError when attempting to fetch resource.", "Load failed"].includes(error.message);
}

export function parseRetryAfter(value: string | null): number | undefined {
  const header = value?.trim();
  if (!header) return undefined;
  const delay = /^\d+$/.test(header) ? Number(header) * 1_000 : Date.parse(header) - Date.now();
  return Number.isFinite(delay) ? Math.max(0, delay) : undefined;
}

export function cloudRetryAfterMs(error: unknown): number {
  const ms = (error as { retryAfterMs?: unknown } | null)?.retryAfterMs;
  return typeof ms === "number" && Number.isFinite(ms) ? Math.max(0, ms) : 0;
}
