/** The runtime installer and the development launchers share this filesystem lock. */
export class LockBusyError extends Error { code: "ELOCKBUSY" }
export function pidAlive(pid: number): boolean;
export function acquireExclusiveLock(options: {
  file: string;
  classify(snapshot: { owner: { pid?: number; token?: string } | null }): "live" | "stale";
}): () => void;
