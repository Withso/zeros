import { encode } from "./ticket";
import type { Lane } from "./meter";

type Direction = {
  bulk: number;
  control: number;
  bytes: number;
  count: number;
  credits: number;
  closed: boolean;
};
const direction = (): Direction => ({
  bulk: 0,
  control: 0,
  bytes: 0,
  count: 0,
  credits: 0,
  closed: false,
});
export function flow() {
  return { client: direction(), host: direction(), handshakes: 0 };
}
export type Flow = ReturnType<typeof flow>;
const window = { bulk: 262144, control: 65536 };

export function address(packet: ArrayBuffer) {
  if (packet.byteLength < 24 || packet.byteLength > 65559) return null;
  const view = new DataView(packet);
  return {
    stream: encode(new Uint8Array(packet, 4, 8)),
    generation: view.getUint32(12),
  };
}

// Routing hints are untrusted. Endpoints compare the encrypted header copy.
// Debt counts wire bytes that the opposite endpoint can return as credit.
export function advance(
  state: Flow,
  from: "host" | "client",
  stage: "pending" | "pairing" | "admitted",
  packet: ArrayBuffer,
): Lane | null {
  const v = new DataView(packet),
    size = v.byteLength;
  if (
    size < 24 ||
    v.getUint8(0) !== 4 ||
    v.getUint8(1) > 3 ||
    v.getUint8(2) > 1 ||
    v.getUint8(3) ||
    v.getUint32(20)
  )
    return null;
  const kind = v.getUint8(1),
    lane = v.getUint8(2) ? "control" : "bulk",
    grant = v.getUint32(16);
  const peer = from === "host" ? state.client : state.host;
  const own = state[from];
  if (own.closed) return null;
  own.bytes += size;
  if (
    stage !== "admitted" &&
    (lane === "bulk" ||
      own.bytes > (stage === "pending" ? 8192 : 16384) ||
      (from === "client" && size > 2088))
  )
    return null;
  if (state.handshakes < 2) {
    if (
      kind !== 0 ||
      size !== 72 ||
      lane !== "control" ||
      grant !== 0 ||
      from !== (state.handshakes === 0 ? "client" : "host")
    )
      return null;
    state.handshakes++;
    return "control";
  }
  const padded = size - 40;
  if (
    !kind ||
    padded < 256 ||
    (padded > 32768 && !(lane === "bulk" && padded === 65519)) ||
    (padded !== 65519 && (padded & (padded - 1)) !== 0)
  )
    return null;
  if (grant > peer[lane]) return null;
  peer[lane] -= grant;
  if (kind === 2) {
    if (size !== 296 || !grant || ++own.credits > peer.count + 4) return null;
    // Standalone credits have send priority, but bulk traffic must never
    // consume the message allowance reserved for answers and cancellation.
    return lane;
  }
  if (kind === 3) {
    if (size !== 296 || lane !== "control" || grant !== 0) return null;
    own.closed = true;
  }
  own.count++;
  own[lane] += size;
  return own[lane] <= window[lane] ? lane : null;
}
