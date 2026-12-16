/** The runtime installer and the development launchers share this filesystem lock. */
export class LockBusyError extends Error { code: "ELOCKBUSY" }
export function pidAlive(pid: number): boolean;
export function acquireExclusiveLock(options: {
  file: string;
  record?: Record<string, unknown>;
  classify(snapshot: { owner: { pid?: number; token?: string; [key: string]: unknown } | null }): "live" | "stale";
  busyMessage?: string;
  recoveryBusyMessage?: string;
  changedMessage?: string;
}): () => void;
export function readRegularFile(file: string): string | null;
