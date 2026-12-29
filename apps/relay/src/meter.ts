import { RELAY_ALLOWANCE } from "@zeros/protocol/relay/allowance";
const { dailyMessages, dailyBytes } = RELAY_ALLOWANCE;
const day = (now: number) => Math.floor(now / 86400000);
/** Milliseconds until the ledger's own next day, by the room's clock: a peer's clock may be skewed. */
export const untilReset = (now: number) => (day(now) + 1) * 86400000 - now;
export type Ledger = {
  day: number;
  /** Closed days only. Older daily ledgers start with no carry. */
  previous?: { messages: number; bytes: number };
  seq: number;
  messages: number;
  bytes: number;
  reservedMessages: number;
  reservedBytes: number;
  shift: number;
  normal: number;
  messageMargin: number;
  byteMargin: number;
};
type Save = (next: Ledger) => void;
export type Progress = { seq: number; messages: number; bytes: number };
function fresh(now: number, seq: number): Ledger {
  return {
    day: day(now),
    seq,
    messages: 0,
    bytes: 0,
    reservedMessages: 0,
    reservedBytes: 0,
    shift: 0,
    normal: 0,
    messageMargin: 1875,
    byteMargin: 1.875 * 2 ** 20,
  };
}
export const initialLedger = (now: number) => fresh(now, 0);
function reconcile(l: Ledger, p: Progress) {
  if (
    p.seq !== l.seq ||
    !Number.isSafeInteger(p.messages) ||
    !Number.isSafeInteger(p.bytes) ||
    p.messages < 0 ||
    p.bytes < 0 ||
    p.messages > l.reservedMessages ||
    p.bytes > l.reservedBytes
  )
    throw Error("invalid progress");
  return {
    ...l,
    messages: l.messages - l.reservedMessages + p.messages,
    bytes: l.bytes - l.reservedBytes + p.bytes,
    reservedMessages: 0,
    reservedBytes: 0,
  };
}
/** A live reservation includes unused capacity. Never report that capacity as traffic. */
export function lifetime(row: Ledger, progress?: Progress) {
  const actual = progress ? reconcile(row, progress) : row;
  return {
    messages: (row.previous?.messages ?? 0) + actual.messages,
    bytes: (row.previous?.bytes ?? 0) + actual.bytes,
  };
}
// Called only for a new host socket. A hibernation wake keeps the original
// progress on its attachment and never charges the unused remainder.
export function openMeter(
  row: Ledger | undefined,
  now: number,
  save: Save,
): Progress {
  let seq = row?.seq ?? 0;
  if (row && row.reservedMessages) {
    seq++;
    save({
      ...row,
      seq,
      reservedMessages: 0,
      reservedBytes: 0,
      shift: Math.min(4, row.shift + 1),
      // Two clean closes may restore the preferred block size, never the
      // daily error allowance. Charge the entire ambiguous block here.
      messageMargin: Math.max(
        0,
        row.messageMargin - Math.max(0, row.reservedMessages - 64),
      ),
      byteMargin: Math.max(
        0,
        row.byteMargin - Math.max(0, row.reservedBytes - 65536),
      ),
      normal: 0,
    });
  }
  if (row && day(now) < row.day) throw Error("clock reversed");
  return { seq, messages: 0, bytes: 0 };
}
export function settle(row: Ledger | undefined, p: Progress, save: Save) {
  if (!row?.reservedMessages) return;
  const next = reconcile(row, p);
  if (++next.normal >= 2) next.shift = 0;
  save(next);
}
/** Count only used records in an open reservation. */
export function reachedDaily(row: Ledger, p: Progress, now: number) {
  if (row.day !== day(now)) return false;
  const actual = reconcile(row, p);
  return actual.messages >= dailyMessages || actual.bytes >= dailyBytes;
}

export function charge(
  row: Ledger | undefined,
  p: Progress,
  now: number,
  length: number,
  save: Save,
  continueCounting = false,
) {
  if (!Number.isInteger(length) || length < 1 || length > 65559)
    throw Error("invalid charge");
  const l = row ?? fresh(now, 0);
  const spent = reconcile(l, p);
  if (day(now) < l.day) throw Error("clock reversed");
  const base = day(now) > l.day ? { ...fresh(now, l.seq), previous: lifetime(spent) } : spent;
  if (!continueCounting && (base.messages >= dailyMessages || base.bytes + length > dailyBytes))
    return false;
  if (
    base !== spent ||
    p.messages === l.reservedMessages ||
    p.bytes + length > l.reservedBytes
  ) {
    const reservedMessages = Math.min(
      continueCounting ? Infinity : dailyMessages - base.messages,
      64 + base.messageMargin,
      Math.max(64, 1000 >> base.shift),
    );
    // The largest valid wire record is 23 bytes bigger than 64 KiB.
    const reservedBytes = Math.min(
      continueCounting ? Infinity : dailyBytes - base.bytes,
      Math.max(
        length,
        Math.min(65536 + base.byteMargin, (1 << 20) >> base.shift),
      ),
    );
    const next = {
      ...base,
      seq: l.seq + 1,
      messages: base.messages + reservedMessages,
      bytes: base.bytes + reservedBytes,
      reservedMessages,
      reservedBytes,
    };
    save(next);
    p.seq = next.seq;
    p.bytes = 0;
    p.messages = 0;
  }
  p.bytes += length;
  p.messages++;
  return true;
}

export const rateLimits = {
  bulk: { messages: 50, burst: 200, bytes: 2 ** 21, capacity: 2 ** 23 },
  control: { messages: 20, burst: 40, bytes: 65536, capacity: 65536 },
};
/** What a computer may send to this many devices: five messages a second for each, and never less than the usual. */
export function hostBulk(devices: number) {
  const messages = Math.max(rateLimits.bulk.messages, 5 * devices);
  return { ...rateLimits.bulk, messages, burst: 4 * messages };
}
const half = 30_000;
/** The most devices in this half minute, and in the one before it. */
export type Devices = { since: number; most: number; before: number };
export const elapsed = (d: Devices, now: number) => now - d.since >= half;
/**
 * A device that left counts for half a minute more. The computer hears of it a moment later, and what it sent
 * until then must not end the others' streams.
 */
export const counted = (d: Devices, count: number, now: number): Devices =>
  elapsed(d, now) ? { since: now, most: count, before: d.most } : { ...d, most: Math.max(d.most, count) };
export type Bucket = { at: number; messages: number; bytes: number };
export type Lane = keyof typeof rateLimits;
export function buckets(now: number, cold = false) {
  function make(lane: Lane) {
    const limits = rateLimits[lane];
    return {
      at: now,
      messages: cold ? 0 : limits.burst,
      bytes: cold ? 0 : limits.capacity,
    };
  }
  return { control: make("control"), bulk: make("bulk") };
}
export function spend(bucket: Bucket, lane: Lane, now: number, size: number, limit = rateLimits[lane]) {
  const dt = Math.max(0, now - bucket.at) / 1000;
  bucket.at = Math.max(now, bucket.at);
  bucket.bytes = Math.min(limit.capacity, bucket.bytes + dt * limit.bytes);
  bucket.messages = Math.min(
    limit.burst,
    bucket.messages + dt * limit.messages,
  );
  if (bucket.bytes < size || bucket.messages < 1) return false;
  bucket.messages--;
  bucket.bytes -= size;
  return true;
}
