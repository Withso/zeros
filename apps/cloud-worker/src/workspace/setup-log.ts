import type { FileHandle } from "node:fs/promises";

/** A saved setup output stays below this. One that reaches it was cut at its end, by a worker before this file. */
export const MAX_LOG_BYTES = 256 * 1024;
const FIRST_BYTES = 64 * 1024;
/** What a cut keeps of the end. The rest is room, so that output is mostly added and seldom written anew. */
const LAST_BYTES = 128 * 1024;
/** How far a cut looks for a line end. A longer line is cut inside. */
const LINE_BYTES = 16 * 1024;

/** A setup's output as it is saved: its first lines, which say what ran, and its newest ones, where a failure stands.
 * One line between them says how much was left out. */
export class SetupLog {
  private work: Promise<unknown> = Promise.resolve();
  /** What the file holds once `work` is done. */
  private readonly saved = Buffer.allocUnsafe(MAX_LOG_BYTES);
  private size = 0;
  private fileSize = 0;
  /** From where on the file doesn't hold it yet. */
  private changed = Infinity;
  private saving = false;
  /** Where the first lines end, and where the newest ones begin after the line between them. */
  private first = 0;
  private last = 0;
  private leftOut = 0;

  constructor(private readonly file: FileHandle, private readonly onError: () => void) {}

  write(text: string): void {
    const added = Buffer.from(text);
    if (!added.length) return;
    if (this.size + added.length < MAX_LOG_BYTES) this.put(added, this.size);
    else this.cut(added);
  }

  /** Between two writes, so that a cut is never read half written. */
  read<T>(read: () => Promise<T>): Promise<T> {
    const result = this.work.then(read);
    this.work = result.catch(() => {});
    return result;
  }

  async written(): Promise<void> { await this.work; }

  private cut(added: Buffer): void {
    let newest = Buffer.concat([this.saved.subarray(this.last, this.size), added]), first = Buffer.alloc(0);
    if (!this.leftOut) {
      const end = breakBefore(newest, FIRST_BYTES);
      first = Buffer.concat([newest.subarray(0, end), Buffer.from(newest[end - 1] === LF ? "" : "\n")]);
      newest = newest.subarray(end);
      this.first = first.length;
    }
    const from = breakAfter(newest, newest.length - LAST_BYTES);
    this.leftOut += from;
    const note = Buffer.from(`[${amount(this.leftOut)} left out here]\n`);
    this.last = this.first + note.length;
    this.put(Buffer.concat([first, note, newest.subarray(from)]), this.first - first.length);
  }

  private put(bytes: Buffer, at: number): void {
    bytes.copy(this.saved, at);
    this.size = at + bytes.length;
    this.changed = Math.min(this.changed, at);
    if (this.saving) return;
    this.saving = true;
    this.work = this.work.then(() => this.save()).catch(() => { this.onError(); });
  }

  /** Everything new since the last time in one write, so that output never piles up behind a slow disk. */
  private async save(): Promise<void> {
    const at = this.changed, size = this.size, bytes = Buffer.from(this.saved.subarray(at, size));
    this.changed = Infinity;
    this.saving = false;
    try {
      await this.file.write(bytes, 0, bytes.length, at);
      if (size < this.fileSize) await this.file.truncate(size);
      this.fileSize = size;
    } catch (error) {
      // The next write makes up for it, so a disk that was full for a moment leaves no hole.
      this.changed = Math.min(this.changed, at);
      throw error;
    }
  }
}

const LF = 10, CR = 13;
/** A progress line has no line end for a long time, but each of its states begins or ends with a return. */
const BREAKS = [LF, CR];
const insideCharacter = (byte: number | undefined) => byte !== undefined && (byte & 0xc0) === 0x80;

/** The end of the last whole line before `limit`. */
function breakBefore(bytes: Buffer, limit: number): number {
  for (const sign of BREAKS) {
    const at = bytes.lastIndexOf(sign, limit - 1);
    if (at >= limit - LINE_BYTES) return at + 1;
  }
  while (insideCharacter(bytes[limit])) limit--;
  return limit;
}

/** The start of the first whole line from `start` on. */
function breakAfter(bytes: Buffer, start: number): number {
  for (const sign of BREAKS) {
    const at = bytes.indexOf(sign, start - 1);
    if (at >= 0 && at < start + LINE_BYTES) return at + 1;
  }
  while (insideCharacter(bytes[start])) start++;
  return start;
}

function amount(bytes: number): string {
  return bytes < 999_500 ? `${Math.max(1, Math.round(bytes / 1_000))} KB` : `${(bytes / 1_000_000).toFixed(1)} MB`;
}
