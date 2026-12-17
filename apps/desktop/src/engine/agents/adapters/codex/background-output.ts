// Bounded tails of Codex command output, for the read-only background task
// output view.
//
// The app-server has no "read a background terminal's output" request. It
// streams `item/commandExecution/outputDelta` for the command item instead,
// keyed by thread and item id, including while the detached process keeps
// running after its turn. Keep the newest part of each recent item so the
// view can show it on demand. Memory stays bounded by both the item count and
// the tail length; the oldest-written item is dropped first.

export const MAX_CODEX_OUTPUT_TAIL_CHARS = 64 * 1024;
export const MAX_CODEX_OUTPUT_TAILS = 24;
/** Ended tasks keep their item route so the view can read once more after the
 * row disappears; bounded like the live inventory. */
export const MAX_CODEX_OUTPUT_ROUTES = 100;

export interface CodexOutputTail {
  output: string;
  totalBytes: number;
  truncated: boolean;
}

const key = (threadId: string, itemId: string): string => `${threadId}\0${itemId}`;

export class CodexCommandOutputTails {
  private readonly tails = new Map<string, CodexOutputTail>();
  private readonly routes = new Map<string, string>();
  /** Items whose tail was dropped, so a read says "gone", not "printed nothing". */
  private readonly evicted = new Set<string>();

  append(threadId: string, itemId: string, delta: string): void {
    if (!threadId || !itemId || !delta) return;
    const id = key(threadId, itemId);
    const previous = this.tails.get(id);
    // Re-insert so iteration order is least recently written first.
    this.tails.delete(id);
    // A dropped item that writes again only has its newest part.
    const dropped = this.evicted.delete(id);
    let output = (previous?.output ?? "") + delta;
    let truncated = previous?.truncated ?? dropped;
    if (output.length > MAX_CODEX_OUTPUT_TAIL_CHARS) {
      let start = output.length - MAX_CODEX_OUTPUT_TAIL_CHARS;
      // Never start on the low half of a surrogate pair.
      const code = output.charCodeAt(start);
      if (code >= 0xdc00 && code <= 0xdfff) start += 1;
      output = output.slice(start);
      truncated = true;
    }
    this.tails.set(id, {
      output,
      totalBytes: (previous?.totalBytes ?? 0) + Buffer.byteLength(delta, "utf8"),
      truncated,
    });
    while (this.tails.size > MAX_CODEX_OUTPUT_TAILS) {
      const oldest = this.tails.keys().next().value;
      if (oldest === undefined) break;
      this.tails.delete(oldest);
      this.evicted.add(oldest);
      if (this.evicted.size > MAX_CODEX_OUTPUT_ROUTES) {
        const first = this.evicted.values().next().value;
        if (first !== undefined) this.evicted.delete(first);
      }
    }
  }

  /** Remember which native item an opaque task id reads from. */
  route(taskId: string, threadId: string, itemId: string): void {
    if (!taskId || !threadId || !itemId) return;
    this.routes.delete(taskId);
    this.routes.set(taskId, key(threadId, itemId));
    while (this.routes.size > MAX_CODEX_OUTPUT_ROUTES) {
      const oldest = this.routes.keys().next().value;
      if (oldest === undefined) break;
      this.routes.delete(oldest);
    }
  }

  /** `undefined` when the task was never routed here or its tail was dropped;
   * an empty tail when it has printed nothing yet. */
  read(taskId: string): CodexOutputTail | undefined {
    const id = this.routes.get(taskId);
    if (id === undefined || this.evicted.has(id)) return undefined;
    const tail = this.tails.get(id);
    return tail ? { ...tail } : { output: "", totalBytes: 0, truncated: false };
  }

  clear(): void {
    this.tails.clear();
    this.routes.clear();
    this.evicted.clear();
  }
}
