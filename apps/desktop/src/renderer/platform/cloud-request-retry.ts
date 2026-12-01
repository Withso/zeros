export function retryableCloudStatus(status: unknown): boolean {
  return typeof status === "number" && ([408, 425, 429].includes(status) || status >= 500 && status < 600);
}

export function retryableCloudRequest(error: unknown): boolean {
  return retryableCloudStatus((error as { status?: unknown } | null)?.status) ||
    error instanceof TypeError || error instanceof DOMException && ["NetworkError", "TimeoutError"].includes(error.name);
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
