import { randomUUID } from "node:crypto";
import {
  acquireExclusiveLock,
  LockBusyError,
  pidAlive,
  readRegularFile,
} from "../../../../../scripts/exclusive-file-lock.mjs";
import type { HostProfileLayout } from "./profile";

export const HOST_LOCK_KIND = "zeros-host";

export interface HostProfileOwnership {
  /** Fences this run's live execution and event cursors; receipts outlive it. */
  bootId: string;
  token: string;
  release(): void;
}

export class HostProfileBusyError extends Error {
  readonly code = "HOST_PROFILE_BUSY";
}

/**
 * One owner per host profile. A recycled PID reads as live, so a stale lock
 * can refuse a start but can never admit a second owner.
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
        if (!Number.isSafeInteger(owner.pid) || (owner.pid as number) <= 0) throw new HostProfileBusyError(`The host lock at ${layout.lockFile} is invalid.`);
        return pidAlive(owner.pid as number) ? "live" : "stale";
      },
      busyMessage: `Another Zeros host is already running with the profile ${layout.root}.`,
      recoveryBusyMessage: `Another Zeros host is recovering the profile ${layout.root}; retry after it finishes.`,
      changedMessage: `The host lock for ${layout.root} changed while starting; retry.`,
    });
  } catch (error) {
    if (error instanceof LockBusyError) throw new HostProfileBusyError(error.message);
    throw error;
  }
  const owner = JSON.parse(readRegularFile(layout.lockFile) ?? "null") as { token?: string; bootId?: string } | null;
  if (owner?.bootId !== bootId || typeof owner.token !== "string") {
    release();
    throw new HostProfileBusyError(`The host lock for ${layout.root} changed while starting; retry.`);
  }
  return { bootId, token: owner.token, release };
}
