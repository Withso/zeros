import { createServer, connect, type Socket } from "node:net";
import { once } from "node:events";

// A loopback cable for one machine. We can drop packets in both directions
// or stop replies after admission, without bypassing WebSocket or storage.
export async function cable(url: string) {
  const sockets = new Set<Socket>();
  let port = Number(new URL(url).port),
    offline = false,
    silent = false;
  const closeAll = () => {
    for (const s of sockets) s.destroy();
  };
  const server = createServer((client) => {
    if (offline) {
      client.destroy();
      return;
    }
    const peer = connect(port, "127.0.0.1");
    for (const sock of [client, peer]) {
      sockets.add(sock);
      sock.on("error", () => sock.destroy());
      sock.on("close", () => {
        sockets.delete(sock);
        (sock === client ? peer : client).destroy();
      });
    }
    client.pipe(peer);
    peer.on("data", (data) => {
      if (!silent) client.write(data);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") throw Error("Missing port");
  return {
    origin: "http://127.0.0.1:" + addr.port,
    cut: () => {
      offline = true;
      closeAll();
    },
    restore: () => {
      silent = false;
      offline = false;
    },
    dropReplies: () => {
      silent = true;
    },
    release: (next: string) => {
      port = Number(new URL(next).port);
      closeAll();
    },
    close: () => {
      closeAll();
      server.close();
    },
  };
}
