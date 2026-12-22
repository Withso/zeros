/** The runtime installer and the development launchers share this filesystem lock. */
export class LockBusyError extends Error { code: "ELOCKBUSY" }
export function pidAlive(pid: number): boolean;
/** Whether the run a lock record names still exists: its PID is alive, in this boot, and started before it wrote the record. */
export function ownerAlive(owner: { pid?: unknown; token?: unknown; at?: unknown; machineBoot?: unknown; started?: unknown }): boolean;
export function lockOwnerIdentity(pid?: number): { machineBoot: string | null; started: string | null };
export function acquireExclusiveLock(options: {
  file: string;
  record?: Record<string, unknown>;
  classify(snapshot: { owner: { pid?: number; token?: string; [key: string]: unknown } | null }): "live" | "stale";
  busyMessage?: string | ((owner: { pid?: number; [key: string]: unknown } | null) => string);
  recoveryBusyMessage?: string;
  changedMessage?: string;
}): () => void;
export function readRegularFile(file: string): string | null;
/** Whether `file` is there and holds only what a power cut before this boot left of it. */
export function leftByPowerCut(file: string): boolean;
/** Whether `file` was last written before this boot. */
export function writtenBeforeBoot(file: string): boolean;
/** Whether a write failed because the disk is full, over quota or read-only. */
export function diskRefused(error: unknown): boolean;
export function lockOwnerState(file: string): "absent" | "live" | "unknown";
