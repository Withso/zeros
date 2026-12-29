import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { sha256 } from "@noble/hashes/sha2.js";
import type { Outcome } from "@zeros/protocol/drive/decide";
import type { Receipt } from "@zeros/protocol/drive/rules";

const outcomes: Outcome[] = ["saved", "same", "merged", "both", "deleted", "kept"];
const encoder = new TextEncoder();
const size = 51;
const secondary = 128;
export const packLimit = 65536;
export const keyBytes = (id: string) => hexToBytes(id.replaceAll("-", ""));
function uuid(bytes: Uint8Array) {
  const hex = bytesToHex(bytes);
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}
function compare(a: Uint8Array, b: Uint8Array) {
  for (let i = 0; i < 16; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}
// A full UUID is the identity. The request fingerprint only detects a
// different operation reusing that UUID. A late save beside another file
// needs a second file UUID to find its original version.
export function encodeReceipt(key: string, receipt: Receipt, at: number) {
  const [file, seq] = receipt.saved_id?.split(":") ?? [];
  const other = file && file !== receipt.file_id;
  const out = new Uint8Array(size + (other ? 16 : 0)),
    v = new DataView(out.buffer);
  out.set(keyBytes(key));
  out.set(keyBytes(receipt.file_id), 16);
  const change = Number(seq ?? 0);
  v.setUint16(32, Math.floor(change / 2 ** 32));
  v.setUint32(34, change);
  v.setUint32(38, Math.ceil(at / 1000));
  out[42] = outcomes.indexOf(receipt.result) | (other ? secondary : 0);
  out.set(sha256(encoder.encode(receipt.request)).subarray(0, 8), 43);
  if (other) out.set(keyBytes(file), size);
  return out;
}
export function* records(bytes: Uint8Array) {
  for (let i = 0; i < bytes.length; ) {
    const end = i + size + (bytes[i + 42] & secondary ? 16 : 0);
    yield bytes.subarray(i, end);
    i = end;
  }
}
export function timestamp(record: Uint8Array) {
  return new DataView(record.buffer, record.byteOffset).getUint32(38) * 1000;
}
export function findReceipt(
  bytes: Uint8Array,
  key: Uint8Array,
  request: string,
  drive: string,
  resolve: (file: string, seq: number) => string | null,
): Receipt | undefined {
  for (const record of records(bytes)) {
    if (compare(record, key) !== 0) continue;
    const v = new DataView(record.buffer, record.byteOffset);
    const file_id = uuid(record.subarray(16, 32));
    const seq = v.getUint16(32) * 2 ** 32 + v.getUint32(34);
    const fp = sha256(encoder.encode(request));
    return {
      drive_id: drive,
      file_id,
      result: outcomes[record[42] & 127],
      request: record.subarray(43, 51).every((b, i) => b === fp[i]) ? request : "",
      saved_id: seq ? resolve(record[42] & secondary ? uuid(record.subarray(size)) : file_id, seq) : null,
    };
  }
}
export function pack(entries: Uint8Array[]) {
  const data = new Uint8Array(entries.reduce((n, row) => n + row.length, 0));
  let offset = 0;
  for (const item of entries) {
    data.set(item, offset);
    offset += item.length;
  }
  return data.buffer;
}
// SQLite seeks the greatest lower bound. Split on actual IDs, so even a
// common prefix across every save cannot force a scan of neighboring pages.
export function split(lower: string, items: Uint8Array[], write: (lower: string, data: ArrayBuffer) => void) {
  const data = pack(items);
  if (data.byteLength <= packLimit) return write(lower, data);
  const sorted = Array.from(records(new Uint8Array(data))).sort(compare);
  const mid = sorted.length >> 1;
  write(lower, pack(sorted.slice(0, mid)));
  write(bytesToHex(sorted[mid].subarray(0, 16)), pack(sorted.slice(mid)));
}
