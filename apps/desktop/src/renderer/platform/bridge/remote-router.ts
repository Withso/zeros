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
}

let router: RemoteRouter | null = null;

export function setRemoteRouter(next: RemoteRouter | null): void {
  router = next;
}

export function remoteRouter(): RemoteRouter | null {
  return router;
}
