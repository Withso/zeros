/** A message too large for one frame travels without its payload. The reader
 * requests pieces by UTF-16 offset, checking the length before publication. */
interface Row { msgId: string; kind: string; createdAt: number; payload: string }
export type RowStub = Omit<Row, "payload"> & { payload: ""; payloadLength: number };
export const rowStub = ({ msgId, kind, createdAt, payload }: Row): RowStub =>
  ({ msgId, kind, createdAt, payload: "", payloadLength: payload.length });

const encoder = new TextEncoder();
export function rowPart(payload: string, offset: number, budget: number) {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > payload.length) return null;
  let end = offset, size = JSON.stringify({ chunk: "", done: false }).length;
  while (end < payload.length) {
    const block = Math.min(8192, payload.length - end);
    const bytes = encoder.encode(JSON.stringify(payload.slice(end, end + block))).length - 2;
    if (end > offset && size + bytes > budget) break;
    size += bytes;
    end += block;
  }
  return { chunk: payload.slice(offset, end), done: end === payload.length };
}
