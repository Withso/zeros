import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";

async function service() {
  const { stdout } = await promisify(execFile)("/usr/bin/systemctl",
    ["show", "zeros-worker.service", "--property=MainPID", "--property=ExecMainStartTimestampMonotonic"],
    { encoding: "utf8", timeout: 1500, maxBuffer: 1024, env: { PATH: "/usr/bin:/bin" } });
  return stdout;
}

// Both clocks are monotonic microseconds on Linux. A later restart cannot supply this boot's start.
export function systemdDelay(output: string, pid: number, nodeStartedUs: number) {
  const started = Number(/^ExecMainStartTimestampMonotonic=(\d+)$/m.exec(output)?.[1]);
  if (Number(/^MainPID=(\d+)$/m.exec(output)?.[1]) !== pid || !Number.isSafeInteger(started) || started <= 0 || started > nodeStartedUs) return;
  return Math.round((nodeStartedUs - started) / 1000);
}

const linux = {
  read: (path: string) => readFileSync(path, "utf8"),
  faults: () => process.resourceUsage().majorPageFault,
  nodeStartedUs: () => Number(process.hrtime.bigint() / 1000n) - Math.round(process.uptime() * 1_000_000),
  service,
};

/** Take the counters at "loaded". Leave the service query and reporting until configuration has finished. */
export function captureWake(loadedMs: number, sources = linux) {
  const sample: { loadedMs: number; majorPageFaults?: number; systemdToNodeMs?: number;
    ioSomeUs?: number; ioFullUs?: number; cpuSomeUs?: number; cpuFullUs?: number } = { loadedMs };
  const started = sources.nodeStartedUs();
  try { sample.majorPageFaults = sources.faults(); } catch { /* Optional process accounting. */ }
  for (const resource of ["io", "cpu"] as const) {
    try {
      const text = sources.read(`/proc/pressure/${resource}`);
      for (const [, kind, raw] of text.matchAll(/^(some|full) .* total=(\d{1,16})$/gm)) {
        if (Number.isSafeInteger(Number(raw))) sample[`${resource}${kind === "some" ? "Some" : "Full"}Us`] = Number(raw);
      }
    } catch { /* This kernel may expose neither or only one pressure file. */ }
  }
  return async () => {
    try {
      const elapsed = systemdDelay(await sources.service(), process.pid, started);
      if (elapsed !== undefined) sample.systemdToNodeMs = elapsed;
    } catch { /* No system manager or it did not answer in time. */ }
    return sample;
  };
}
