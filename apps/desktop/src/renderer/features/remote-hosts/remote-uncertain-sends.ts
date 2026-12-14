import type { RemoteDestination } from "@zeros/protocol/remote-host";
import type { RemoteUncertainSend } from "../../platform/bridge/remote-host-bridge";

/**
 * What the window may offer for a send whose result never arrived, from
 * what the host reported about it:
 *
 * | Evidence                        | Offer                                                         |
 * |---------------------------------|---------------------------------------------------------------|
 * | sent (no reply yet) or accepted | Check status                                                  |
 * | `unconfirmed`                   | Retry with the original id and identical request; Dismiss     |
 * | `unknown`, `outcome-unknown`    | A prompt: duplicate warning, Send prompt as new when its original text is here; Dismiss |
 * | may have run, original retained | Check status; Dismiss                                         |
 * | restored after a restart        | Dismiss                                                       |
 *
 * `succeeded` and `failed` settle the send, so it is no longer listed. A
 * same-id retry is offered only for `unconfirmed`: a missing receipt does not
 * show that the host never received it, so only the identical request may go
 * again. Only a prompt is ever sent again under a new id; a workspace or chat
 * creation never is, whatever the evidence. A send restored after a restart
 * kept neither its parameters nor its destination, so it can't be asked
 * about or sent again.
 */
/** The only operation that may be sent again under a new id, after the duplicate warning. */
export const RESENDABLE_OPERATION = "AGENT_PROMPT";

export type RemoteUncertainAction = "check-status" | "retry" | "send-as-new" | "dismiss";

export interface RemoteUncertainCard {
  send: RemoteUncertainSend;
  state: "no-reply" | "unconfirmed" | "running" | "outcome-unknown" | "may-have-run";
  actions: RemoteUncertainAction[];
  /** Sending it again could run it twice. */
  duplicateWarning: boolean;
  /** Restored after a restart: nothing about it but that it may have run. */
  restored: boolean;
}

export function remoteUncertainCard(send: RemoteUncertainSend, hasOriginal: boolean): RemoteUncertainCard {
  const restored = send.destination === null;
  const card = (state: RemoteUncertainCard["state"], actions: RemoteUncertainAction[], duplicateWarning = false): RemoteUncertainCard =>
    ({ send, state, actions, duplicateWarning, restored });
  switch (send.status) {
    case "sent":
      return card("no-reply", ["check-status"]);
    case "unconfirmed":
      return card("unconfirmed", ["retry", "dismiss"]);
    case "accepted":
      return card("running", ["check-status"]);
    case "unknown":
    case "outcome-unknown":
      return card("outcome-unknown", hasOriginal && !restored && send.operation === RESENDABLE_OPERATION ? ["send-as-new", "dismiss"] : ["dismiss"], true);
    case "may-have-run":
      return card("may-have-run", restored ? ["dismiss"] : ["check-status", "dismiss"], true);
  }
}

/**
 * Whether a send belongs to this destination: the same workspace, or the
 * same repository for a create (which may name only its repository). A send
 * restored after a restart names none, so it belongs to its host only and
 * never blocks a workspace.
 */
export function uncertainSendConcerns(send: RemoteUncertainSend, destination: RemoteDestination): boolean {
  const sent = send.destination;
  if (!sent || sent.hostId !== destination.hostId || sent.kind !== destination.kind) return false;
  return sent.kind === "workspace"
    ? destination.kind === "workspace" && sent.workspaceId === destination.workspaceId
    : destination.kind === "repository" && sent.repositoryId === destination.repositoryId;
}
