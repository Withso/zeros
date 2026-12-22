/**
 * The seam between the workspace runtime client and remote hosts. While no
 * router is installed (the internal feature is off, or this is not the Mac
 * app), a request naming a remote host fails closed where it is checked, as
 * before. A router claims every request naming one and answers it itself,
 * so remote work never reaches Local credential preparation or Cloud peer
 * selection.
 */
export type RemoteWireRecord = Record<string, unknown>;

export interface RemoteRouter {
  /** Whether the request names a remote host anywhere in its envelope. */
  claims(message: RemoteWireRecord): boolean;
  request(message: RemoteWireRecord): Promise<RemoteWireRecord>;
  /** Whether the host this value names can be asked now. */
  connected(value: unknown): boolean;
  /** Differs whenever that host's connection or grant has. */
  accessKey(value: unknown): string;
}

/** With a frame, something on a host changed; without one, a host's connection or grant did. */
export type RemoteRouterListener = (frame?: RemoteWireRecord) => void;

let router: RemoteRouter | null = null;
const listeners = new Set<RemoteRouterListener>();

export function setRemoteRouter(next: RemoteRouter | null): void {
  router = next;
  notifyRemoteRouter();
}

export function onRemoteRouterChange(listener: RemoteRouterListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function notifyRemoteRouter(frame?: RemoteWireRecord): void {
  for (const listener of [...listeners]) listener(frame);
}

export function remoteRouter(): RemoteRouter | null {
  return router;
}
