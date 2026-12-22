import { randomUUID } from "node:crypto";
import {
  acquireExclusiveLock,
  LockBusyError,
  ownerAlive,
  readRegularFile,
} from "../../../../../scripts/exclusive-file-lock.mjs";
import type { HostProfileLayout } from "./profile";

export const HOST_LOCK_KIND = "zeros-host";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface HostProfileOwnership {
  /** Fences this run's live execution and event cursors; receipts outlive it. */
  bootId: string;
  token: string;
  release(): void;
}

export class HostProfileBusyError extends Error {
  readonly code = "HOST_PROFILE_BUSY";
}

/** A live owner holds the lock or is taking it over, so waiting can help. A damaged lock never clears by itself. */
export class HostProfileHeldError extends HostProfileBusyError {}

/**
 * One owner per host profile. A lock left by a run that ended (an earlier
 * boot, or a PID now used by a process that started later) is recovered;
 * anything uncertain refuses the start rather than admit a second owner.
 */
export function acquireHostProfileLock(layout: HostProfileLayout): HostProfileOwnership {
  const bootId = randomUUID();
  let release: () => void;
  try {
    release = acquireExclusiveLock({
      file: layout.lockFile,
      record: { kind: HOST_LOCK_KIND, bootId, profileRoot: layout.root },
      classify: ({ owner }) => {
        if (!owner || owner.kind !== HOST_LOCK_KIND) throw new HostProfileBusyError(`The host lock at ${layout.lockFile} is not a Zeros host lock; stop its owner before removing it.`);
        // Only a complete record for this exact profile may be retired as stale.
        const valid = Number.isSafeInteger(owner.pid) && (owner.pid as number) > 0
          && typeof owner.bootId === "string" && UUID.test(owner.bootId)
          && typeof owner.token === "string" && owner.token.length > 0
          && owner.profileRoot === layout.root;
        if (!valid) throw new HostProfileBusyError(`The host lock at ${layout.lockFile} is invalid or names another profile; stop its owner before removing it.`);
        return ownerAlive(owner) ? "live" : "stale";
      },
      busyMessage: owner => `Another Zeros host (process ${Number(owner?.pid)}) is already running with the profile ${layout.root}.`,
      recoveryBusyMessage: `Another Zeros host is recovering the profile ${layout.root}; retry after it finishes.`,
      changedMessage: `The host lock for ${layout.root} changed while starting; retry.`,
    });
  } catch (error) {
    if (error instanceof LockBusyError) throw new HostProfileHeldError(error.message);
    throw error;
  }
  let token: string;
  try {
    const owner = JSON.parse(readRegularFile(layout.lockFile) ?? "null") as { token?: unknown; bootId?: unknown } | null;
    if (owner?.bootId !== bootId || typeof owner.token !== "string") throw new HostProfileBusyError(`The host lock for ${layout.root} changed while starting; retry.`);
    token = owner.token;
  } catch (error) {
    try { release(); } catch { /* the confirmation failure is the one to report */ }
    throw error instanceof HostProfileBusyError ? error : new HostProfileBusyError(`The host lock for ${layout.root} could not be confirmed: ${(error as Error).message}`);
  }
  return { bootId, token, release };
}
