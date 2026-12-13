import type { RemoteAccessEndedReason } from "@zeros/protocol/remote-pairing";
import type { SshCarrierEvidence } from "./ssh-carrier";

/**
 * A paired host's connection state, chosen strictly from evidence (gate 2
 * plan, 2.4 table). The carrier supplies SSH evidence; the Zeros protocol
 * supplies the two that need the host's own signed word.
 */
export type RemoteHostConnectionState =
  | "unreachable"
  | "ssh-key-changed"
  | "device-key-changed"
  | "host-not-running"
  | "access-revoked"
  | "ssh-access-denied";

export type RemoteHostEvidence =
  | SshCarrierEvidence
  /** The host's challenge named a different device key than the pin (`signRemoteAdmission` refused it). */
  | { kind: "device-key-changed" }
  /** A signed, challenge-bound `access-ended` that verified against the pinned device key. */
  | { kind: "access-ended"; verified: true; reason: RemoteAccessEndedReason };

export interface RemoteHostStateReading {
  state: RemoteHostConnectionState;
  /** Why, where one state has several sources. Never shown as a different state. */
  cause?: string;
}

export function remoteHostStateOf(evidence: RemoteHostEvidence): RemoteHostStateReading {
  switch (evidence.kind) {
    case "ssh-host-key-changed":
      return { state: "ssh-key-changed" };
    case "device-key-changed":
      return { state: "device-key-changed" };
    case "host-not-running":
      return { state: "host-not-running" };
    case "ssh-auth-denied":
      return { state: "ssh-access-denied" };
    case "access-ended":
      return evidence.reason === "revoked" ? { state: "access-revoked" } : { state: "access-revoked", cause: evidence.reason };
    // A missing pin is not a rotation: the host can't be verified, so it is not reached.
    case "ssh-host-key-unpinned":
    case "ssh-host-key-unknown":
      return { state: "unreachable", cause: "ssh-host-key-not-pinned" };
    case "ssh-host-key-unverified":
      return { state: "unreachable", cause: "ssh-host-key-unverified" };
    case "ssh-unreachable":
      return { state: "unreachable", cause: evidence.cause };
    case "ended":
      return { state: "unreachable", cause: "disconnected" };
  }
}

/** Either key-changed state blocks execution until the host is paired again. */
export function remoteHostStateBlocksExecution(state: RemoteHostConnectionState): boolean {
  return state === "ssh-key-changed" || state === "device-key-changed" || state === "access-revoked";
}
