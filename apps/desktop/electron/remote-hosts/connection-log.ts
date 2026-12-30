/** Why this app itself ended a connection to one computer, or to all of them, as one main-log line. `computer` is the start of
 * its random ID, and a detail only a short lower-case code (the kind of a frame, an operation), so that no name, address, key or
 * word of a chat can reach the log. */
export type HungUp =
  | "bad-frame" | "bad-event" | "bad-grant" | "bad-access" | "bad-result" | "bad-answer" | "bad-preview" | "unsigned-end" | "access-ended"
  | "relay-frame" | "relay-carrier" | "too-many-events" | "event-not-taken" | "not-sent" | "no-answer" | "start" | "snapshot-needed"
  | "turned-off" | "not-entitled" | "window-ended" | "account-changed";

const CODE = /^[A-Za-z][A-Za-z0-9_.-]{0,47}$/;

export function logHungUp(computer: string | null, reason: HungUp, detail?: unknown, sink: (line: string) => void = line => console.warn(line)): void {
  const code = typeof detail === "string" && CODE.test(detail) ? ` detail=${detail}` : "";
  sink(`[remote-hosts] connection ended here computer=${computer === null ? "all" : computer.slice(0, 8)} reason=${reason}${code}`);
}
