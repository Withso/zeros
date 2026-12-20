export const REMOTE_UNAVAILABLE_MESSAGE = "Remote workspaces aren't available yet";

export function remoteUnavailableError(): Error {
  return Object.assign(new Error(REMOTE_UNAVAILABLE_MESSAGE), { code: "REMOTE_UNAVAILABLE" });
}

export function isRemoteUnavailableError(error: unknown): boolean {
  return !!error && typeof error === "object" && (error as { code?: unknown }).code === "REMOTE_UNAVAILABLE";
}
