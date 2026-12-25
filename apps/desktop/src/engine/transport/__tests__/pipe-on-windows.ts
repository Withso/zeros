import { randomUUID } from "node:crypto";
import { createServer, type Server, type Socket } from "node:net";
import { RemoteHostTransport } from "../remote-host";

/**
 * Windows has no private Unix socket, so a host there serves only through the Relay. The rules behind both ways are the same,
 * and most tests reach them through that socket: on Windows they get a pipe in its place, which the program itself never opens.
 */
if (process.platform === "win32") {
  type Opened = { accept(socket: Socket): void; server: Server | null; location: { socketPath: string } | null };
  (RemoteHostTransport.prototype as unknown as { startDirect(this: Opened): Promise<void> }).startDirect = async function () {
    const socketPath = `\\\\.\\pipe\\zeros-test-${randomUUID()}`, server = createServer({ allowHalfOpen: false }, socket => this.accept(socket));
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socketPath, resolve); });
    this.server = server;
    this.location = { socketPath };
  };
}
