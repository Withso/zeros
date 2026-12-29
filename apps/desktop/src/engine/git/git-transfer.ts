import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { killTree } from "../host/process-tree";

const active = new Map<ChildProcess, () => void>();
const forceExit = () => { for (const child of active.keys()) killTree(child, "SIGKILL"); };

export async function stopGitTransfers() {
  await Promise.allSettled([...active].map(([child, stop]) => {
    stop();
    return once(child, "exit");
  }));
}

/** Fetch and clone supply their own cancellation signals. */
export function runGitTransfer(command: string, args: string[], cwd: string | undefined,
  env: NodeJS.ProcessEnv | undefined, signal: AbortSignal, onProgress?: (chunk: string) => void,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd, env, windowsHide: true, detached: process.platform !== "win32", stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    let force: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      if (force) return;
      killTree(child, "SIGTERM");
      force = setTimeout(() => killTree(child, "SIGKILL"), 5_000);
    };
    if (!active.size) process.once("exit", forceExit);
    active.set(child, stop);
    signal.addEventListener("abort", stop, { once: true });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-64 * 1024);
      onProgress?.(chunk);
    }).on("error", stop);
    function finish(code: number | null) {
      active.delete(child);
      if (!active.size) process.removeListener("exit", forceExit);
      signal.removeEventListener("abort", stop);
      clearTimeout(force);
      child.stderr.destroy(); // A helper may keep its end of the pipe open after Git exits.
      if (force) killTree(child, "SIGKILL");
      if (code === 0 && !force) resolve({ stdout: "", stderr });
      else reject(Object.assign(new Error("Git transfer stopped"), { stderr, code }));
    }
    child.once("error", () => finish(null));
    child.once("exit", finish);
  });
}
