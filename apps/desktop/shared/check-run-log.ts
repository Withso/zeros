// Keep in sync with the copy in apps/control-plane/src/cloud/github-http.ts, which deploys on its own and imports no
// workspace package.

/** How much of a job log's end one read keeps: the last few thousand lines. */
export const CHECK_LOG_TAIL_BYTES = 256 * 1024;
/** A job log past this size is not downloaded to its end; it reads as too large. */
export const CHECK_LOG_MAX_BYTES = 64 * 1024 * 1024;

/** A GitHub Actions job log's end as text: `log` null when the log is too large to read, `truncated` when earlier lines
 * were dropped. The body is read once; only the last `CHECK_LOG_TAIL_BYTES` are held. */
export async function checkLogTail(
  body: ReadableStream<Uint8Array> | null | undefined,
): Promise<{ log: string | null; truncated: boolean }> {
  const chunks: Uint8Array[] = [];
  let held = 0, total = 0;
  const reader = body?.getReader();
  if (reader) {
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        total += chunk.value.byteLength;
        if (total > CHECK_LOG_MAX_BYTES) {
          await reader.cancel().catch(() => {});
          return { log: null, truncated: true };
        }
        chunks.push(chunk.value);
        held += chunk.value.byteLength;
        while (chunks.length > 1 && held - chunks[0]!.byteLength >= CHECK_LOG_TAIL_BYTES) held -= chunks.shift()!.byteLength;
      }
    } finally {
      reader.releaseLock();
    }
  }
  const bytes = new Uint8Array(held);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  const truncated = total > CHECK_LOG_TAIL_BYTES;
  let start = truncated ? held - CHECK_LOG_TAIL_BYTES : 0;
  // A cut lands mid-line, maybe mid-character: start after the next line break.
  if (truncated) { const newline = bytes.indexOf(0x0a, start); start = newline < 0 ? start : newline + 1; }
  return { log: new TextDecoder().decode(bytes.subarray(start)).replace(/^\uFEFF/, ""), truncated };
}
