import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const WORKER_HEARTBEAT_INTERVAL_MS = 10_000;

/** Contract with the VM's root watchdog (control plane cloud/runtime.ts
 * WORKER_WATCHDOG_SERVICE): it reads `pid=<pid> seq=<n>` from `heartbeat/beat`
 * and kills this process when `seq` stops advancing. Checkpoints leave the
 * `heartbeat` folder out (checkpoint.ts). The writes come from an event-loop
 * timer, so a blocked or stopped loop stops them. */
export function startWorkerHeartbeat(directory: string): () => void {
  const folder = join(directory, "heartbeat"), path = join(folder, "beat"), next = join(folder, `beat.${process.pid}.next`);
  let seq = 0;
  const beat = () => {
    seq += 1;
    try {
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      writeFileSync(next, `pid=${process.pid} seq=${seq}\n`, { mode: 0o600, flag: "wx" });
      renameSync(next, path);
    } catch {
      // A beat that cannot advance must not stay behind: an unchanged one reads as a frozen worker.
      for (const stale of [next, path]) try { rmSync(stale, { force: true }); } catch { /* best effort */ }
    }
  };
  beat();
  const timer = setInterval(beat, WORKER_HEARTBEAT_INTERVAL_MS);
  timer.unref();
  return () => clearInterval(timer);
}
