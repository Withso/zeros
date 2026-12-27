/** Latest bridge version understood by the engine and worker. */
export const PROTOCOL_VERSION = 23 as const;

/** CONNECTED precedes capability discovery. Its envelope still works on v22.
 * New messages require an explicit capability from the current socket. */
export const BRIDGE_GREETING_VERSION = 22 as const;

/** Raise only when dropping support for older deployed clients is acceptable. */
export const MIN_SUPPORTED_PROTOCOL = 2 as const;

export function isCompatible(
  remoteVersion: number,
  minSupported: number = MIN_SUPPORTED_PROTOCOL,
  maxSupported: number = PROTOCOL_VERSION,
): boolean {
  return (
    Number.isInteger(remoteVersion) &&
    remoteVersion >= minSupported &&
    remoteVersion <= maxSupported
  );
}
