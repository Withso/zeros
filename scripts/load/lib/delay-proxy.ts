// A loopback TCP proxy that holds every chunk for a fixed time in each direction, so a local Postgres behaves like a
// distant one (round trip ≈ 2 × delay). For testing how the control plane behaves on a slow database link.
import net from "node:net";

export async function startDelayProxy(target: { host: string; port: number }, delayMs: number): Promise<{ port: number; close(): Promise<void> }> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer(client => {
    const upstream = net.connect(target.port, target.host);
    for (const socket of [client, upstream]) { sockets.add(socket); socket.once("close", () => sockets.delete(socket)); }
    // Chunks are scheduled with the same delay in arrival order, so ordering holds; an end follows the last chunk.
    const forward = (from: net.Socket, to: net.Socket) => {
      from.on("data", chunk => { setTimeout(() => { if (!to.destroyed) to.write(chunk); }, delayMs); });
      from.on("end", () => setTimeout(() => to.end(), delayMs));
      from.on("error", () => to.destroy());
      from.on("close", () => setTimeout(() => to.destroy(), delayMs));
    };
    forward(client, upstream); forward(upstream, client);
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => resolve()); });
  return {
    port: (server.address() as net.AddressInfo).port,
    close: () => new Promise<void>(resolve => { for (const socket of sockets) socket.destroy(); server.close(() => resolve()); }),
  };
}
