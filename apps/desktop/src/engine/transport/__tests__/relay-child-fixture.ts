import { randomToken } from "@zeros/protocol/relay/credentials";
import { RelayChildLink } from "../relay-child";
import { HostRelaySockets } from "../relay-sockets";

process.once("message", async ({ token, roomId }: { token: string; roomId: string }) => {
  const link = new RelayChildLink(process);
  const server = await HostRelaySockets.start({
    enabled: true, runtimeDir: "", token, roomId, roomKey: randomToken(32), link,
    accept: stream => ({ packet: packet => stream.send(packet), closed() {} }),
  });
  process.once("disconnect", () => { void server.stop(); });
  process.send!("listening");
});
