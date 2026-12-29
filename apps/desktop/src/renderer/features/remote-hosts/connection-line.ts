import { REMOTE_AUTHORITY_REFUSALS, type RemoteAuthorityRefusal } from "@zeros/protocol/remote-authority";
import { useEffect, useReducer } from "react";
import { isMacPlatform } from "../../platform/mac";
import { useDocumentActive } from "../../state/use-document-active";
import { lastSeenText } from "../settings/machine-text";
import { PAUSED_BY_ZEROS } from "./remote-chat-words";
import type { RemoteMachine } from "./remote-workspaces-sync";
import { useUpdatingVersion } from "./updating-computers";

export const NOT_ADDED = "Not added on this Mac";
const REFUSED: Record<string, string> = {
  "ssh-key-changed": "This computer’s SSH key changed. Check that it’s the same computer, then add it again.",
  "device-key-changed": "This computer no longer has the identity you added. Check that it’s the same computer, then add it again.",
  "relay-full": "This computer has as many devices connected as it can take. Try again when one has left.",
};

const ENDED = "This Mac’s access to that computer has ended. Add it again.";
export const connectRefusal = (reason = "", own = false) => own && reason === "not-a-member" ? ENDED : Object.hasOwn(REMOTE_AUTHORITY_REFUSALS, reason) ? REMOTE_AUTHORITY_REFUSALS[reason as RemoteAuthorityRefusal]
  : reason === "access-revoked" || reason === "access-expired" ? ENDED
    : Object.hasOwn(REFUSED, reason) ? REFUSED[reason]! : "Couldn’t connect to this machine.";

export function useConnectionLine(machine: RemoteMachine | undefined, active: boolean): string | null {
  const version = useUpdatingVersion(machine?.hostId ?? "");
  const absent = machine?.cause === "relay-host-offline" || machine?.cause === "relay-host-stale";
  const ticking = useDocumentActive(active && absent && !machine?.expired && machine?.lastSeen != null);
  const [, tick] = useReducer(n => n + 1, 0);
  useEffect(() => {
    if (!ticking) return;
    const timer = setInterval(tick, 60_000);
    return () => clearInterval(timer);
  }, [ticking]);

  if (!machine) return null;
  const { state, cause, lastSeen, retryAt } = machine;
  if (machine.takenOff) return NOT_ADDED;
  if (machine.noAccess) return "No access";
  if (state === "access-revoked" || state === "access-expired") return ENDED;
  if (state === "device-key-changed" || state === "ssh-key-changed") return REFUSED[state]!;
  if (machine.paused) return PAUSED_BY_ZEROS;
  if (cause === "offline") return isMacPlatform() ? "This Mac is offline." : "This computer is offline.";
  if (machine.expired) return REMOTE_AUTHORITY_REFUSALS["directory-expired"];
  if (machine.connected || machine.recovering) return null;
  if (state === "relay-allowance-used" && retryAt && retryAt > Date.now()) {
    const time = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(retryAt);
    return `Used its connection allowance for today. Connects again at ${time}.`;
  }
  if (state === "relay-full") return REFUSED[state]!;
  if (cause === "update-required") return REMOTE_AUTHORITY_REFUSALS[cause];
  if (version) return `Updating to ${version}…`;
  if (absent) return "Can’t be reached. It may be off or asleep." + (lastSeen == null ? "" : ` ${lastSeenText(lastSeen, false)}.`);
  if (cause === "relay-unavailable" || cause === "relay-disconnected") return "Zeros can’t be reached.";
  return null;
}
