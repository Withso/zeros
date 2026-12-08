/** catalog-events-v1 in main: the account security stream's cloud workspace hints, for main's own consumers. The
 * renderer receives the same hints as `cloud-catalog-changed` / `cloud-catalog-stream` events, plus the upstream-only
 * (`detail: false`) ones, which change no document that main reads. */
export type CloudCatalogSignal = { kind: "hint"; workspaceId: string } | { kind: "stream"; live: boolean };

const listeners = new Set<(signal: CloudCatalogSignal) => void>();
let live = false;

/** Whether the stream offers catalog hints now. */
export function cloudCatalogLive(): boolean { return live; }

export function onCloudCatalogSignal(listener: (signal: CloudCatalogSignal) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function publishCloudCatalogSignal(signal: CloudCatalogSignal): void {
  if (signal.kind === "stream") live = signal.live;
  for (const listener of [...listeners]) {
    try { listener(signal); } catch { /* A consumer never affects the stream. */ }
  }
}
