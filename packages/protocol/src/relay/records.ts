import { concatBytes } from "../crypto/primitives";
import type { RelaySession } from "../crypto/noise/relay-noise";
import { NK_MESSAGE_OVERHEAD } from "../crypto/noise/nk";

export type Lane = "bulk" | "control";
export type StreamId = {
  readonly streamId: bigint;
  readonly generation: number;
};
export const BODY = { bulk: 65_481, control: 32_730 };
export const WINDOW = { bulk: 262_144, control: 65_536 };
const KIND = { handshake: 0, data: 1, credit: 2, close: 3 } as const;
const HEADER = 24;
const INNER = HEADER + 14;
const TAG = 16;

export interface RecordParts {
  kind: "data" | "credit" | "close";
  lane: Lane;
  grant: number;
  seq: number;
  index: number;
  count: number;
  total: number;
  bytes: Uint8Array;
}

function view(bytes: Uint8Array) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function header(
  id: StreamId,
  kind: keyof typeof KIND,
  lane: Lane,
  grant: number,
) {
  const out = new Uint8Array(HEADER);
  const data = view(out);
  out[0] = 4;
  out[1] = KIND[kind];
  out[2] = lane === "control" ? 1 : 0;
  data.setBigUint64(4, id.streamId);
  data.setUint32(12, id.generation);
  data.setUint32(16, grant);
  if (
    data.getBigUint64(4) !== id.streamId ||
    data.getUint32(12) !== id.generation ||
    data.getUint32(16) !== grant
  )
    throw new Error("Invalid stream header");
  return out;
}

function check(match: boolean) {
  if (!match) throw new Error("Invalid relay record");
}

export function handshakeRecord(id: StreamId, data: Uint8Array) {
  check(data.length === NK_MESSAGE_OVERHEAD);
  return concatBytes(header(id, "handshake", "control", 0), data);
}

export function readHandshake(id: StreamId, packet: Uint8Array) {
  check(packet.length === HEADER + NK_MESSAGE_OVERHEAD);
  check(header(id, "handshake", "control", 0).every((b, i) => b === packet[i]));
  return packet.subarray(HEADER);
}

export function wireSize(lane: Lane, length: number) {
  check(length >= 0 && length <= BODY[lane]);
  const padded = 2 ** Math.ceil(Math.log2(Math.max(256, INNER + length)));
  return HEADER + TAG + Math.min(padded, BODY[lane] + INNER);
}

export function sealRecord(
  session: RelaySession,
  id: StreamId,
  record: RecordParts,
) {
  const clear = header(id, record.kind, record.lane, record.grant);
  const plain = new Uint8Array(
    wireSize(record.lane, record.bytes.length) - HEADER - TAG,
  );
  plain.set(clear);
  const fields = view(plain);
  fields.setUint32(24, record.seq);
  fields.setUint16(28, record.index);
  fields.setUint16(30, record.count);
  fields.setUint32(32, record.total);
  fields.setUint16(36, plain.length - INNER - record.bytes.length);
  plain.set(record.bytes, INNER);
  return concatBytes(clear, session.seal(plain));
}

export function openRecord(
  session: RelaySession,
  id: StreamId,
  packet: Uint8Array,
): RecordParts {
  check(packet.length >= 296 && packet.length <= 65_559);
  const plain = session.open(packet.subarray(HEADER));
  const fields = view(plain);
  const kind =
    plain[1] === KIND.data
      ? "data"
      : plain[1] === KIND.credit
        ? "credit"
        : "close";
  const lane = plain[2] === 0 ? "bulk" : "control";
  const grant = fields.getUint32(16);
  // Check against the local stream as well as the clear routing copy.
  check(
    header(id, kind, lane, grant).every(
      (b, i) => plain[i] === b && packet[i] === b,
    ),
  );
  const end = plain.length - fields.getUint16(36);
  check(end >= INNER && plain.subarray(end).every((b) => b === 0));
  const bytes = plain.subarray(INNER, end);
  check(packet.length === wireSize(lane, bytes.length));
  const seq = fields.getUint32(24);
  const index = fields.getUint16(28);
  const count = fields.getUint16(30);
  const total = fields.getUint32(32);
  if (kind === "data") {
    check(
      total > 4 && count === Math.ceil(total / BODY[lane]) && index < count,
    );
    check(bytes.length === Math.min(total - index * BODY[lane], BODY[lane]));
    if (index === 0) check(view(bytes).getUint32(0) === total - 4);
  } else {
    check(!seq && !index && !count && !total && !bytes.length);
    check(kind === "credit" ? grant > 0 : lane === "control" && grant === 0);
  }
  return { kind, lane, grant, seq, index, count, total, bytes };
}
