import { randomUUID } from "node:crypto";
import { MAX_BRIDGE_FRAME_BYTES } from "@zeros/protocol/schemas";
import { rowPart, rowStub } from "@zeros/protocol/transcript-parts";
import { windowMessagePayload, type PersistedMessage } from "../db/messages";
import { headRev } from "../db/sync";

// Leave room for the response envelope, cursor, scope and legacy steer annotations.
const PAGE_BYTES = MAX_BRIDGE_FRAME_BYTES - 64 * 1024;
const epoch = randomUUID();
const encoded = (row: PersistedMessage) => Buffer.byteLength(JSON.stringify(row)) + 1;

/** One SQLite walk, newest first. Small pages need only string lengths:
 * even a JSON escape costs at most six bytes per UTF-16 code unit. */
export class TranscriptPage {
  private estimated: PersistedMessage[] | undefined = [];
  private remaining = PAGE_BYTES;
  private oversized = false;

  include = (row: PersistedMessage): boolean => {
    if (this.oversized) return false;
    if (this.estimated) {
      const cost = 128 + 6 * (row.payload.length + row.kind.length + row.msgId.length);
      if (cost <= this.remaining) {
        this.estimated.push(row);
        this.remaining -= cost;
        return true;
      }
      this.remaining = this.estimated.reduce((left, item) => left - encoded(item), PAGE_BYTES);
      this.estimated = undefined;
    }
    const bytes = row.payload.length > this.remaining ? row.payload.length : encoded(row);
    if (bytes > this.remaining) {
      // No earlier row should be pulled in front of a single oversized row.
      this.oversized = this.remaining === PAGE_BYTES;
      return false;
    }
    this.remaining -= bytes;
    return true;
  };

  finish(messages: PersistedMessage[], prompt?: PersistedMessage) {
    const splitPrompt = prompt && !this.include(prompt);
    return {
      messages: this.oversized ? [rowStub(messages[0])] : messages,
      ...(prompt && { turnOpening: splitPrompt ? rowStub(prompt) : prompt }),
      ...((this.oversized || splitPrompt) && { at: { epoch, after: headRev() } }),
    };
  }
}

export function readRowPart(chatId: string, msgId: string, run: string, after: number, offset: number) {
  const payload = run === epoch && Number.isSafeInteger(after) && after >= 0
    ? windowMessagePayload(chatId, msgId, after) : undefined;
  return (payload === undefined ? null : rowPart(payload, offset, 4 * 1024 * 1024)) ?? { reset: true };
}
