import { callHostAdmin, HostNotRunningError, type HostAdminResult } from "../../src/engine/host/admin-channel";
import type { RemoteGrantSummary } from "@zeros/protocol/remote-pairing";
import { localProfileRoot } from "./local-carrier";

export interface LocalAttachRequest {
  pairingId?: string;
  controllerKey: string;
  account: string;
  /** What this app derived from the connection. The host's own review must show the same. */
  expect?: { hostKey: string; code: string };
}
export type LocalAttachResult = { ok: true; controllerId: string } | { ok: false; reason: string };
/** How the app reaches the owner's side of a host on this computer. */
export interface LocalHostOwner {
  /** `ready`, or why this account's app cannot attach now. Opens no pairing. */
  standing(profileId: string, account: string): Promise<string>;
  attach(profileId: string, request: LocalAttachRequest): Promise<LocalAttachResult>;
  /** What the host allows this controller now; null when it allows nothing, undefined when it did not answer. */
  grant(profileId: string, controllerId: string): Promise<RemoteGrantSummary | null | undefined>;
}

const CONFIRM_WAIT_MS = 5_000;

/**
 * Only the OS user that runs a host can open its admin channel. The host
 * decides whether this app may attach or a typed code is needed.
 */
export function localHostOwner(find: (profileId: string) => string | null = localProfileRoot): LocalHostOwner {
  return {
    async standing(profileId, account) {
      const root = find(profileId);
      if (!root) return "not-found";
      try {
        const result = await callHostAdmin(root, { op: "desktop.standing", account });
        return result.ok && "standing" in result ? result.standing : "not-available";
      } catch (error) { return unanswered(error); }
    },
    async attach(profileId, request) {
      const root = find(profileId);
      return root ? attachAt(root, request) : { ok: false, reason: "not-found" };
    },
    async grant(profileId, controllerId) {
      const root = find(profileId);
      if (!root) return undefined;
      try {
        const listed = await callHostAdmin(root, { op: "grants.list" });
        if (!listed.ok || !("grants" in listed)) return undefined;
        const grant = listed.grants.find(entry => entry.controllerId === controllerId);
        return grant && grant.revokedAt === undefined ? {
          grantEpoch: grant.epoch, repositories: grant.repositories, ...(grant.expiresAt === undefined ? {} : { expiresAt: grant.expiresAt }),
        } : null;
      } catch { return undefined; }
    },
  };
}

/** A host from an earlier release closes the connection on a request it does not know. */
const unanswered = (error: unknown) => error instanceof HostNotRunningError ? "not-running" : "not-available";

async function attachAt(root: string, { pairingId, controllerKey, account, expect }: LocalAttachRequest): Promise<LocalAttachResult> {
  const deadline = Date.now() + CONFIRM_WAIT_MS;
  for (;;) {
    let result: HostAdminResult;
    try {
      let id = pairingId;
      if (expect) {
        const listed = await callHostAdmin(root, { op: "pairing.pending" });
        const waiting = listed.ok && "pairings" in listed ? listed.pairings.find(entry => entry.controllerKey === controllerKey) : undefined;
        if (!waiting || waiting.hostKey !== expect.hostKey || waiting.comparisonCode !== expect.code) return { ok: false, reason: "wrong-pairing" };
        id = waiting.pairingId;
      }
      if (!id) return { ok: false, reason: "wrong-pairing" };
      result = await callHostAdmin(root, { op: "desktop.attach", pairingId: id, controllerKey, account });
    } catch (error) {
      return { ok: false, reason: unanswered(error) };
    }
    if (result.ok) return "approved" in result ? { ok: true, controllerId: result.approved.controllerId } : { ok: false, reason: "not-available" };
    // The signed confirmation can still be on its way to the host.
    if (result.reason !== "not-confirmed" || Date.now() >= deadline) return { ok: false, reason: result.reason };
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}
