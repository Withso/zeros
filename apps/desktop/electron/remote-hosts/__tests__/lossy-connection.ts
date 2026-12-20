// Wraps the driver's SSH runs (DriverDeps.connection) to lose one frame on
// purpose, deterministically: a host's result after the host has executed the
// send, the controller's request before the host ever sees it, or the host's
// pairing verdict after the owner approved. Either way
// the run then ends, as a dropped connection would. Also counts runs and the
// frames the controller sent, so a refused command can be shown to send none.

import { Duplex } from "node:stream";
import { encodeRemoteFrame, RemoteFrameDecoder } from "../../../src/engine/transport/remote-frames";
import type { CarrierConnection } from "../controller";

type Frame = Record<string, unknown>;

export interface LossyConnections {
  /** SSH runs that got past the driver's checks and were opened. */
  launches: number;
  /** Frames the controller sent over every run. */
  sent: number;
  /** The next request this matches is delivered; its result is lost and the run ends once the host has answered it. */
  loseResultOf: ((frame: Frame) => boolean) | null;
  /** The next request this matches never reaches the host, and the run ends. */
  loseRequest: ((frame: Frame) => boolean) | null;
  /** The next pairing verdict is lost, after the host decided it, and the run ends. */
  loseVerdict: boolean;
  wrap(connection: CarrierConnection): CarrierConnection;
}

export function lossyConnections(): LossyConnections {
  const state: LossyConnections = {
    launches: 0,
    sent: 0,
    loseResultOf: null,
    loseRequest: null,
    loseVerdict: false,
    wrap: connection => {
      state.launches += 1;
      const fromHost = new RemoteFrameDecoder();
      const fromController = new RemoteFrameDecoder();
      const losing = new Set<unknown>();
      let ending = false;
      const duplex: Duplex = new Duplex({
        write(chunk: Buffer, _encoding, callback) {
          const kept: Frame[] = [];
          for (const frame of fromController.push(chunk) as Frame[]) {
            state.sent += 1;
            if (ending) continue;
            if (state.loseRequest?.(frame)) {
              state.loseRequest = null;
              ending = true;
              continue;
            }
            if (state.loseResultOf?.(frame)) {
              state.loseResultOf = null;
              losing.add(frame.id);
            }
            kept.push(frame);
          }
          if (kept.length) connection.stream.write(Buffer.concat(kept.map(frame => encodeRemoteFrame(frame))));
          callback();
          if (ending) connection.close();
        },
        read() {},
        final(callback) {
          connection.stream.end();
          callback();
        },
        destroy(error, callback) {
          connection.stream.destroy();
          callback(error);
        },
      });
      connection.stream.on("data", (chunk: Buffer) => {
        if (ending) return;
        const out: Buffer[] = [];
        for (const frame of fromHost.push(chunk) as Frame[]) {
          // The host answered, so it has executed the send: its answer and everything after it are lost with the run.
          const lostVerdict = frame.type === "pair-verdict" && state.loseVerdict;
          if (lostVerdict) state.loseVerdict = false;
          if (lostVerdict || (frame.type === "result" && losing.has(frame.id))) {
            ending = true;
            connection.close();
            break;
          }
          out.push(encodeRemoteFrame(frame));
        }
        if (out.length) duplex.push(Buffer.concat(out));
      });
      connection.stream.on("end", () => duplex.push(null));
      connection.stream.on("close", () => duplex.destroy());
      connection.stream.on("error", () => undefined);
      return { stream: duplex, ended: connection.ended, close: () => connection.close(), pin: connection.pin };
    },
  };
  return state;
}
