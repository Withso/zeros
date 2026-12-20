import { MAX_BRIDGE_FRAME_BYTES } from "@zeros/protocol/schemas";

/**
 * The remote host's wire framing, shared by the host transport and the
 * controller. Depends on nothing but the frame size limit, so the Electron
 * controller can speak it without loading the host.
 */

const HEADER_BYTES = 4;

export class FrameError extends Error {}

/** Length-prefixed (4-byte big-endian) UTF-8 JSON, at most MAX_BRIDGE_FRAME_BYTES of body. */
export function encodeRemoteFrame(value: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(value), "utf8");
  if (body.length > MAX_BRIDGE_FRAME_BYTES) throw new FrameError("frame too large");
  const header = Buffer.alloc(HEADER_BYTES);
  header.writeUInt32BE(body.length, 0);
  return Buffer.concat([header, body]);
}

/**
 * Incremental decoder. Throws on an oversized, empty or malformed frame; the
 * caller closes the connection. `limit` is read from each frame's 4-byte
 * header as soon as the header arrives, before its body is waited for or
 * parsed, so a caller can hold an unadmitted connection to a small limit and
 * raise it once admitted, frame by frame, even within one coalesced chunk.
 */
export class RemoteFrameDecoder {
  private buffered: Buffer = Buffer.alloc(0);

  constructor(public limit: number = MAX_BRIDGE_FRAME_BYTES) {}

  push(chunk: Buffer): unknown[] {
    this.append(chunk);
    const frames: unknown[] = [];
    for (let next = this.next(); next; next = this.next()) frames.push(next.frame);
    return frames;
  }

  append(chunk: Buffer): void {
    this.buffered = this.buffered.length ? Buffer.concat([this.buffered, chunk]) : chunk;
    this.checkHeader();
  }

  /** The next complete frame with its wire length, or null until more bytes arrive. */
  next(): { frame: unknown; bytes: number } | null {
    if (!this.checkHeader()) return null;
    const length = this.buffered.readUInt32BE(0);
    if (this.buffered.length < HEADER_BYTES + length) return null;
    const body = this.buffered.subarray(HEADER_BYTES, HEADER_BYTES + length);
    this.buffered = this.buffered.subarray(HEADER_BYTES + length);
    let frame: unknown;
    try {
      frame = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
    } catch {
      throw new FrameError("frame is not JSON");
    }
    return { frame, bytes: length };
  }

  private checkHeader(): boolean {
    if (this.buffered.length < HEADER_BYTES) return false;
    const length = this.buffered.readUInt32BE(0);
    if (length === 0 || length > Math.min(this.limit, MAX_BRIDGE_FRAME_BYTES)) throw new FrameError("frame size out of bounds");
    return true;
  }
}
