import type { RemoteAccessEndedReason } from "@zeros/protocol/remote-pairing";
import type { RelayEvidence } from "./relay-carrier";
import type { SshCarrierEvidence } from "./ssh-carrier";

/**
 * A remote host's state on the controller, chosen strictly from evidence
 * (gate 2 plan, 2.4 table). The carrier supplies SSH evidence; the Zeros
 * protocol supplies the ones that need the host's own signed word.
 *
 * `not-set-up` and `verify-ssh-key` are enrollment states, not connection
 * failures: there is no confirmed SSH key to check the host against. Neither
 * is ever resolved by recording a key automatically; only the owner's
 * independent confirmation records one.
 */
export type RemoteHostConnectionState =
  /** No SSH key was ever confirmed for this host. */
  | "not-set-up"
  /** A paired host whose recorded SSH key is missing or can't be read as exactly one key. */
  | "verify-ssh-key"
  | "unreachable"
  /** The Relay room's daily allowance is used. It returns at 00:00 UTC; a Connect before `retryAt` doesn't dial. */
  | "relay-allowance-used"
  | "relay-full"
  | "ssh-key-changed"
  | "device-key-changed"
  | "host-not-running"
  | "ssh-access-denied"
  /** Permanent: this controller's access was revoked. */
  | "access-revoked"
  /** The grant reached its expiry: it needs renewing. */
  | "access-expired"
  /** The grant changed: the controller is admitted again under the current one. */
  | "permissions-changed";

export type RemoteHostEvidence =
  | SshCarrierEvidence
  | RelayEvidence
  /** The host's challenge named a different device key than the pin (`signRemoteAdmission` refused it). */
  | { kind: "device-key-changed" }
  /** A signed, challenge-bound `access-ended` that verified against the pinned device key. */
  | { kind: "access-ended"; verified: true; reason: RemoteAccessEndedReason };

/** What the controller knows about the host beyond this run's evidence. */
export interface RemoteHostContext {
  /** The host was paired (a device key and SSH key were confirmed) at some point. */
  paired: boolean;
}

export interface RemoteHostStateReading {
  state: RemoteHostConnectionState;
  /** Why, where one state has several sources. Never shown as a different state. */
  cause?: string;
  /** With `relay-allowance-used`: the earliest a Connect dials again, just after the Relay's 00:00 UTC reset. */
  retryAt?: number;
  /** With `relay-allowance-used`: the room's own time until its reset, as it reported it. The controller turns it into `retryAt`. */
  resetIn?: number;
}

/** Revocation is permanent, expiry needs renewal, a grant change needs admission under the current grant. */
const ACCESS_ENDED: Readonly<Record<RemoteAccessEndedReason, RemoteHostConnectionState>> = {
  revoked: "access-revoked",
  expired: "access-expired",
  "grant-changed": "permissions-changed",
};

export function remoteHostStateOf(evidence: RemoteHostEvidence, context: RemoteHostContext): RemoteHostStateReading {
  switch (evidence.kind) {
    case "relay-notice":
      if (evidence.code === "full") return { state: "relay-full", cause: "relay-full" };
      if (evidence.code === "quota-daily") {
        const { resetIn } = evidence;
        return { state: "relay-allowance-used", cause: "relay-quota-daily", ...(resetIn === undefined ? {} : { resetIn }) };
      }
      return { state: "unreachable", cause: "relay-" + evidence.code };
    case "relay-unavailable":
    case "relay-disconnected":
    case "relay-protocol-error":
      return { state: "unreachable", cause: evidence.kind };
    case "ssh-host-key-changed":
      return { state: "ssh-key-changed" };
    case "device-key-changed":
      return { state: "device-key-changed" };
    case "host-not-running":
      return { state: "host-not-running" };
    case "ssh-auth-denied":
      return { state: "ssh-access-denied" };
    case "access-ended":
      return { state: ACCESS_ENDED[evidence.reason] };
    // No key to verify the host against: never a rotation, never re-pinned here.
    case "ssh-host-key-unpinned":
    case "ssh-host-key-unknown":
      return context.paired ? { state: "verify-ssh-key", cause: "ssh-host-key-missing" } : { state: "not-set-up" };
    case "ssh-host-key-pin-unverifiable":
      return context.paired ? { state: "verify-ssh-key", cause: "ssh-host-key-unverifiable" } : { state: "not-set-up", cause: "ssh-host-key-unverifiable" };
    case "ssh-host-key-pin-mismatch":
      return context.paired ? { state: "verify-ssh-key", cause: "ssh-host-key-pin-mismatch" } : { state: "not-set-up", cause: "ssh-host-key-pin-mismatch" };
    case "ssh-host-key-unverified":
      return { state: "unreachable", cause: "ssh-host-key-unverified" };
    case "ssh-unreachable":
      return { state: "unreachable", cause: evidence.cause };
    case "ended":
      return { state: "unreachable", cause: "disconnected" };
  }
}

/**
 * Whether the owner must act (pair again, verify the SSH key, renew access or
 * be admitted again) before this controller executes on the host. The other
 * states clear when a later connection authenticates. In every state, only a
 * connected, authenticated and currently granted controller executes.
 */
export function remoteHostStateBlocksExecution(state: RemoteHostConnectionState): boolean {
  return state === "not-set-up" || state === "verify-ssh-key" || state === "ssh-key-changed" || state === "device-key-changed" ||
    state === "access-revoked" || state === "access-expired" || state === "permissions-changed";
}

/**
 * Whether the host, or the proof of who it is, turned this person away: only
 * their own Connect tries it again. A grant that changed, or a host still
 * waiting for its list of people, says nothing against them.
 */
export function remoteHostRefused({ state, cause }: RemoteHostStateReading): boolean {
  return (remoteHostStateBlocksExecution(state) && state !== "permissions-changed") || state === "ssh-access-denied" ||
    cause === "not-a-member" || cause === "update-required";
}
