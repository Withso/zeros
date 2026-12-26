import type { Socket } from "node:net";
import WebSocket from "ws";
import type { ReadSocket } from "./direct";

/** One direct socket to a workspace's VM: the port-auth cookie and grant headers, no redirects, no compression. */
export function dialReadSocket(url: string, protocol: string, headers: Record<string, string>, maxPayload: number): ReadSocket {
  const socket = new WebSocket(url, protocol, { headers, maxPayload, perMessageDeflate: false, followRedirects: false, handshakeTimeout: 10_000 });
  let connection: Socket | undefined;
  socket.once("upgrade", response => { connection = response.socket; });
  return Object.assign(socket, { received: () => connection?.bytesRead ?? 0 }) as unknown as ReadSocket;
}
