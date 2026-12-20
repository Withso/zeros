// Exit codes for a host profile or Cloud mirror that a service manager runs
// unattended. A manager must not restart after a permanent code, or it loops
// on a stop only the owner can clear. The numbers are a contract shared with
// the mirror runner and the service definitions: a new reason takes the next
// unused number, and numbers are never reused. 3 stays the one-shot
// commands' "not running" and is never a service exit.
export const SERVICE_EXIT = Object.freeze({
  /** Stopped on purpose, by a signal or the owner. */
  stopped: 0,
  /** Any other failure: retried with back-off. */
  failed: 1,
  /** Bad arguments or configuration. Permanent. */
  usage: 2,
  /** Relay no longer knows the host's room. Permanent until the host is started with a login. */
  relayRoomGone: 4,
  /** The sign-in session expired or cannot be renewed. Permanent until `zeros login`. */
  needsSignIn: 5,
  /** The owner ended access: revoked, retired or disconnected. Permanent. */
  ended: 6,
  /** The stored unlock key cannot be used. Permanent until it is stored again. */
  unlockUnavailable: 7,
  /** Waiting for the person: a mirror conflict, a changed or copied folder, or changed metadata. Permanent. */
  needsAttention: 8,
  /** A known-transient condition (sysexits EX_TEMPFAIL), such as a locked Keychain or a store not yet running. Retried with back-off. */
  retryLater: 75,
});

const PERMANENT = new Set<number>([
  SERVICE_EXIT.usage, SERVICE_EXIT.relayRoomGone, SERVICE_EXIT.needsSignIn, SERVICE_EXIT.ended,
  SERVICE_EXIT.unlockUnavailable, SERVICE_EXIT.needsAttention,
]);

/** Whether a service manager must not restart after this exit code. */
export function isPermanentServiceExit(code: number): boolean {
  return PERMANENT.has(code);
}

/** Every permanent code, for systemd's RestartPreventExitStatus=. */
export const PERMANENT_SERVICE_EXITS: readonly number[] = Object.freeze([...PERMANENT].sort((a, b) => a - b));
