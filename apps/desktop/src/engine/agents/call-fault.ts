/** One line in the engine's log when a call from an agent fails for a reason that nobody foresaw. The agent hears only that it didn't
 * complete. It names the operation, the kind of the fault and where it happened, never what the fault says: that can hold words of a
 * chat, a path or a key. */
export function logCallFault(operation: string, error: unknown, log: (line: string) => void = line => console.error(line)): void {
  const name = error instanceof Error && /^[A-Za-z]{1,40}$/.test(error.name) ? error.name : "unknown", { code } = (error ?? {}) as { code?: unknown };
  log(`[Zeros] A call from an agent failed: operation=${/^[a-z.-]{1,40}$/.test(operation) ? operation : "unknown"} fault=${name}${typeof code === "string" && /^[A-Z][A-Z0-9_]{1,47}$/.test(code) ? ` code=${code}` : ""}${placeOf(error)}`);
}

/** The first frame: the function and its position, without the file's path, which can hold the person's name. */
function placeOf(error: unknown): string {
  const { message, stack } = error instanceof Error ? error : {};
  if (typeof stack !== "string" || message === undefined) return "";
  // The words come first in it, and may look like a frame.
  const said = message ? stack.indexOf(message) : 0;
  if (said < 0) return "";
  const frame = /^\s+at (?:(?:async |new )*([\w$.<>]{1,80}) )?\(?.*?(:\d+:\d+)\)?$/m.exec(stack.slice(said + message.length));
  return frame ? ` at=${frame[1] ?? ""}${frame[2]}` : "";
}
