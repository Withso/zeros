import { spawn, type ChildProcess } from "node:child_process";
import { killTree } from "../host/process-tree";

const transfers = new Set<ChildProcess>();
function stopTransfers() {
  for (const child of transfers) killTree(child, "SIGTERM");
}

/** Git --progress writes carriage-return updates to stderr. Keep only a bounded
 * tail for error classification, even on a transfer lasting hours. */
export function runGitTransfer(command: string, args: string[], cwd: string | undefined,
  env: NodeJS.ProcessEnv | undefined, idleMs: number, signal?: AbortSignal,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd, env, windowsHide: true, detached: process.platform !== "win32", stdio: ["ignore", "ignore", "pipe"],
    });
    if (!transfers.size) process.once("exit", stopTransfers);
    transfers.add(child);
    let stderr = "";
    let stopping = false;
    let force: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      killTree(child, "SIGTERM");
      force = setTimeout(() => killTree(child, "SIGKILL"), 2_000);
    };
    const timer = setTimeout(stop, idleMs);
    signal?.addEventListener("abort", stop, { once: true });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-64 * 1024);
      timer.refresh();
    }).on("error", stop);
    child.once("error", reject);
    child.once("close", code => {
      transfers.delete(child);
      if (!transfers.size) process.removeListener("exit", stopTransfers);
      clearTimeout(timer);
      clearTimeout(force);
      signal?.removeEventListener("abort", stop);
      if (stopping) killTree(child, "SIGKILL");
      const result = { stdout: "", stderr };
      if (code === 0 && !stopping) resolve(result);
      else reject(Object.assign(new Error("Git transfer stopped"), result, { code }));
    });
  });
}
