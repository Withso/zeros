// Isolated engine child. Echo a single encrypted pre-admission probe only.
// No controller is admitted and no app operation is dispatched by this fixture.
import { RelayKeys } from "@zeros/protocol/relay/rotation";
import { handshakeRecord, readHandshake } from "@zeros/protocol/relay/records";
import { ReassemblyBudget, RelayStream } from "@zeros/protocol/relay/stream";
import { HostRelaySockets } from "../../../transport/relay-sockets";
import { startHarness } from "../../../transport/__tests__/remote-host-fixtures";

async function start({ dir, token, roomId, roomKey }: { dir: string; token: string; roomId: string; roomKey: string }) {
  const h = await startHarness(dir, { device: {} });
  const keys = new RelayKeys(h.hostSigner!, { roomId, environment: "dev" });
  const cert = keys.current(Date.now());
  const memory = new ReassemblyBudget();
  let streams = 0;
  const server = await HostRelaySockets.start({
    enabled: true, runtimeDir: h.runtimeDir, token, roomId, roomKey,
    accept(peer) {
      streams++;
      const id = { streamId: Buffer.from(peer.info.stream, "base64url").readBigUInt64BE(), generation: peer.info.generation };
      let stream: RelayStream | undefined;
      return {
        packet(packet) {
          if (!stream) {
            const tunnel = keys.accept(cert.generation, readHandshake(id, packet), Date.now());
            stream = new RelayStream(id, tunnel.session, "host", memory);
            peer.send(handshakeRecord(id, tunnel.message));
          } else {
            const value = stream.receive(packet);
            if (value) {
              stream.queue("control", value);
              peer.send(stream.next()!);
            }
          }
        },
        closed() { streams--; stream?.abort(); },
      };
    },
  });
  process.on("message", async command => {
    if (command === "probe") {
      await server.publish(cert);
      const pass = await server.issue("session");
      process.send!({ cert, pass });
    } else if (command === "detached") {
      process.send!(!server.connected && streams === 0);
    } else if (command === "stop") {
      await server.stop();
      await h.transport.stop();
      h.pairings?.close();
      h.db.close();
      process.disconnect();
    }
  });
  process.send!("ready");
}
process.once("message", start);
