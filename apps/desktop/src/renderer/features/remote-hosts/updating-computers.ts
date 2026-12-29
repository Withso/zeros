import { useSyncExternalStore } from "react";
import type { HostUpdate } from "@zeros/protocol/remote-host-update";
import { activeRemoteHostBridge } from "../../platform/bridge/remote-host-bridge";
import { onRemoteRouterChange } from "../../platform/bridge/remote-router";
import { getOrganizationStoreGeneration } from "../team/team-store";

/** A computer that takes longer to come back may not be updating at all. */
const LONGEST_MS = 3 * 60_000;

interface Seen { version: string; pairing: string; account: number; ended?: { at: number; timer: ReturnType<typeof setTimeout> } }
/** Computers whose last answer to this app was that an update waits or runs. */
const seen = new Map<string, Seen>();
const listeners = new Set<() => void>();
let stopFollowing: (() => void) | undefined;

const tell = () => { for (const listener of [...listeners]) listener(); };

function forget(hostId: string) {
  clearTimeout(seen.get(hostId)?.ended?.timer);
  if (seen.delete(hostId)) tell();
  if (seen.size) return;
  stopFollowing?.();
  stopFollowing = undefined;
}

/** An answer counts until the connection it came over has ended and begun again. */
function follow() {
  for (const [hostId, known] of [...seen]) {
    const host = activeRemoteHostBridge()?.host(hostId);
    // Without `reconnects`, somebody disconnected it: it doesn't come back by itself.
    if (host?.pairing !== known.pairing || (host.connected ? known.ended : !host.reconnects)) forget(hostId);
    else if (!host.connected && !known.ended) {
      known.ended = { at: Date.now(), timer: setTimeout(() => forget(hostId), LONGEST_MS) };
      tell();
    }
  }
}

/** What a computer said of its own update, or null once this person took it back. */
export function heardOfUpdate(hostId: string, pairing: string, account: number, said: HostUpdate | "none" | null): void {
  // At night a computer only looks for a newer version, which ends no connection.
  const moving = said && said !== "none" && said.available && (said.state === "waiting" || said.state === "updating");
  if (account !== getOrganizationStoreGeneration()) return;
  if (!moving || !said.available) return forget(hostId);
  const known = seen.get(hostId);
  if (known?.pairing === pairing && known.account === account && known.version === said.available) return;
  forget(hostId);
  seen.set(hostId, { pairing, account, version: said.available });
  stopFollowing ??= onRemoteRouterChange(follow);
}

/** Whether this computer is away for an update, as far as this app knows. */
export function useAwayForUpdate(hostId: string): boolean {
  return !!useUpdatingVersion(hostId);
}

export function useUpdatingVersion(hostId: string): string | null {
  return useSyncExternalStore(subscribe, () => {
    const known = seen.get(hostId);
    return !!known?.ended && known.account === getOrganizationStoreGeneration() && Date.now() - known.ended.at < LONGEST_MS ? known.version : null;
  }, () => null);
}
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
