export const REMOTE_UNAVAILABLE_MESSAGE = "Remote workspaces aren't available yet";

export function remoteUnavailableError(): Error {
  return Object.assign(new Error(REMOTE_UNAVAILABLE_MESSAGE), { code: "REMOTE_UNAVAILABLE" });
}

export function isRemoteUnavailableError(error: unknown): boolean {
  return !!error && typeof error === "object" && (error as { code?: unknown }).code === "REMOTE_UNAVAILABLE";
}

export const REMOTE_UNSUPPORTED_MESSAGE = "This isn't available in a workspace on another computer yet.";

/** The host offers no such thing, so nothing was sent to it. */
export function remoteUnsupportedError(operation: string): Error {
  return Object.assign(new Error(REMOTE_UNSUPPORTED_MESSAGE), { code: "REMOTE_UNSUPPORTED", operation });
}

/** Also from a reader that kept only the message. */
export function isRemoteUnsupported(error: unknown): boolean {
  if (typeof error === "object" && error !== null && (error as { code?: unknown }).code === "REMOTE_UNSUPPORTED") return true;
  return (error instanceof Error ? error.message : error) === REMOTE_UNSUPPORTED_MESSAGE;
}

/** The host answered with part of what was asked for. Showing it would hide the rest. */
export function remoteTooLargeError(message: string): Error {
  return Object.assign(new Error(message), { code: "REMOTE_TOO_LARGE" });
}

/** The host answered, and refused. */
export class RemoteRefusedError extends Error {
  readonly code = "REMOTE_REFUSED";
  constructor(readonly reason: string) {
    super(`The remote host refused this request (${reason}).`);
  }
}
