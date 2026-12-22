// What the two halves of the live two-person run share: names, handed files
// and the short notes the host leaves in the shared checkout for the window.
import type { RemoteCapability } from "@zeros/protocol/remote-host";

/** Everything a repository's grant can hold. What a person may use of it, the organization's list decides. */
export const EVERYTHING: RemoteCapability[] = ["read", "edit", "create-workspace", "commit-local", "push-publish", "run-agent", "terminal"];
/** Written by the owner's window in their own workspace, and read by the person at the computer: no message between machines carries them. */
export const CUES = { sharing: "live-sharing.txt", pushed: "live-pushed.txt", finished: "live-finished.txt" } as const;

/** `planted`: marks this run's names, which must not be found in anything Zeros keeps. `member`: whose account to share with, and the workspace to guess. */
export interface OwnerInvited { invitation: { hostId: string; roomId: string }; planted: string; repositoryId: string; until: number; member: { accountId: string; workspaceId: string } }

/** Fixed step names, printed as each begins. */
export const HOST_STEPS = [
  "build the standalone release", "install it for this home", "install managed OpenCode and its loopback model", "make a repository and a host profile",
  "sign in a", "sign in b", "sign in c", "enroll the computer", "make a project and place the repository", "add the owner and the member",
  "wait for Relay", "start the host through Relay", "pair the member", "refuse the outsider", "invite the owner", "wait for the code",
  "approve the owner", "keep workspaces apart", "share", "see the owner's turn", "trust the member", "queue behind the owner's turn", "commit as each person",
  "wait for the push", "remove the member", "wait for the owner", "done",
] as const;
export const OWNER_STEPS = [
  "wait for the invitation", "pair", "wait for approval", "connect", "create a private workspace", "see nothing of the member's", "share",
  "start a turn", "see the member's waiting message", "stop and see the pause", "resume and see the member's turn",
  "commit", "press Push and cancel", "press Push and allow", "see the member removed", "done",
] as const;
