import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const WORKER_HEARTBEAT_INTERVAL_MS = 10_000;

/** Contract with the VM's root watchdog (control plane cloud/runtime.ts
 * WORKER_WATCHDOG_SERVICE): it reads `pid=<pid> seq=<n>` from `heartbeat` and
 * kills the unit when the unit's main process stops advancing `seq`. The
 * writes come from an event-loop timer, so a blocked or stopped loop stops them. */
export function startWorkerHeartbeat(directory: string): () => void {
  const path = join(directory, "heartbeat"), next = `${path}.next`;
  let seq = 0;
  const beat = () => {
    seq += 1;
    try {
      writeFileSync(next, `pid=${process.pid} seq=${seq}\n`, { mode: 0o600 });
      renameSync(next, path);
    } catch { /* A missed beat only brings the watchdog closer; the worker never fails on it. */ }
  };
  beat();
  const timer = setInterval(beat, WORKER_HEARTBEAT_INTERVAL_MS);
  timer.unref();
  return () => clearInterval(timer);
}
