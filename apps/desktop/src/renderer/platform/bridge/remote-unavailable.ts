import { CHECKOUT_REFUSALS } from "../../../../shared/remote-checkout-contract";
import { githubDeclined } from "../../../../shared/remote-github-confirmation";
import { REMOTE_SCRIPT_FAILURES } from "@zeros/protocol/remote-scripts";
import { REMOTE_AUTHORITY_REFUSALS } from "@zeros/protocol/remote-authority";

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

/** The person answered the system's own GitHub question with Cancel. */
export class GithubDeclined extends Error {}

/** The one thing somebody can do something about there, in the same words everywhere. */
export const noSpaceOn = (computer = "that computer") => `There is no space left on ${computer}. Make some room there, then try again.`;

/** Why a file doesn't go to another computer, in the same words in the message box and beside its message. */
export const FILE_PROBLEMS: Readonly<Record<string, string>> = {
  "attachments-full": "This workspace already holds 1 GB of sent files. Start a new workspace to send more.",
  "file-not-sent": "This file didn’t reach that computer. Send it again.",
  "file-gone": "Its file is no longer on this Mac. Attach it again.",
  "files-full": "1 GB of files already waits on this Mac. Send or delete some first.",
  "no-space-here": noSpaceOn("this Mac"),
  "storage-locked": "Unlock this Mac’s keychain, then try again.",
};
const IN_THE_BOX: Readonly<Record<string, string>> = {
  ...FILE_PROBLEMS,
  "attachment-missing": "This file isn’t on that computer. Attach it again.",
  "not-connected": "Connect to that computer first.",
  "capability-not-granted": "This device may not run agents there.",
};
export const fileProblem = (reason: string, computer?: string): string =>
  reason === "no-space" ? noSpaceOn(computer) : Object.hasOwn(IN_THE_BOX, reason) ? IN_THE_BOX[reason]! : FILE_PROBLEMS["file-not-sent"]!;

export function panelFailure(reason: string, computer?: string) {
  if (reason === "no-space") return new Error(noSpaceOn(computer));
  if (reason === githubDeclined.code) return new GithubDeclined(githubDeclined.message);
  if (Object.hasOwn(REMOTE_SCRIPT_FAILURES, reason)) return new Error(REMOTE_SCRIPT_FAILURES[reason as keyof typeof REMOTE_SCRIPT_FAILURES]);
  if (Object.hasOwn(REMOTE_AUTHORITY_REFUSALS, reason))
    return new Error(REMOTE_AUTHORITY_REFUSALS[reason as keyof typeof REMOTE_AUTHORITY_REFUSALS]);
  if (reason === "git-identity-missing" || reason === "branch-missing") return new Error(CHECKOUT_REFUSALS[reason]);
  if (reason === "untracked-files-not-granted") return new Error("The owner of this computer must allow this device to see untracked files.");
  if (reason === "capability-not-granted" || reason === "denied") return new Error("This device doesn’t have permission to do that on this computer.");
  if (reason === "uncertain" || reason === "outcome-unknown") return new Error("No answer came back. This may have already happened. Check its status before trying again.");
  console.warn("[paired workspace] Action refused", /^[a-z][a-z0-9-]{0,63}$/.test(reason) ? reason : "unknown");
  return new Error("The other computer refused this action.");
}

export class PendingPanelChange extends Error {
  constructor(readonly operationId: string, readonly check: () => Promise<string>, readonly dismiss: () => Promise<void>) {
    super("No answer came back. This may have already happened.");
  }
}
