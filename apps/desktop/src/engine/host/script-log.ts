import { REMOTE_SCRIPT_LOG_BYTES, type RemoteScriptLog } from "@zeros/protocol/remote-scripts";
import { redactLogSecrets } from "@zeros/protocol/scrub";
import type { HostSessionTripwire } from "./agent-sessions";

const RETAINED = 8 * REMOTE_SCRIPT_LOG_BYTES;
const continuation = (byte: number | undefined) => byte !== undefined && (byte & 0xc0) === 0x80;

export class ScriptLog {
  private pending = "";
  private discard = false;
  private bytes = Buffer.alloc(0);
  private offset = 0;

  constructor(readonly operationId: string, private readonly detector: Pick<HostSessionTripwire, "scan">) {}

  // A pipe chunk can end halfway through a credential. Commit only complete, scrubbed lines.
  push(chunk: string) {
    let start = 0, clean = "";
    while (start < chunk.length) {
      const newline = chunk.indexOf("\n", start);
      const end = newline < 0 ? chunk.length : newline + 1;
      if (this.pending.length + end - start > RETAINED) {
        this.pending = "";
        this.discard = true;
      }
      if (!this.discard) this.pending += chunk.slice(start, end);
      if (newline >= 0) clean += this.takeLine();
      start = end;
    }
    this.append(clean);
  }

  finish() {
    this.append(this.takeLine());
  }

  private takeLine() {
    const line = this.discard || this.detector.scan(this.pending) ? "[redacted]\n" : redactLogSecrets(this.pending);
    this.pending = "";
    this.discard = false;
    return line;
  }

  private append(clean: string) {
    if (!clean) return;
    const all = Buffer.concat([this.bytes, Buffer.from(clean)]);
    let drop = Math.max(0, all.length - RETAINED);
    while (continuation(all[drop])) drop++;
    this.offset += drop;
    this.bytes = all.subarray(drop);
  }

  page(from: number): RemoteScriptLog | null {
    const cursor = Math.max(from, this.offset), start = cursor - this.offset;
    if (start > this.bytes.length || continuation(this.bytes[start])) return null;
    let end = Math.min(this.bytes.length, start + REMOTE_SCRIPT_LOG_BYTES);
    while (continuation(this.bytes[end])) end--;
    return { operationId: this.operationId, cursor, nextCursor: this.offset + end, truncated: cursor !== from,
      more: end < this.bytes.length, log: this.bytes.toString("utf8", start, end) };
  }
}
