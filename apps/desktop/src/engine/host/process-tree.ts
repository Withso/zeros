import { spawn, type ChildProcess } from "node:child_process";

/** Git and every helper it started end together, so nothing goes on writing. The child was started `detached`, except on Windows. */
export function killTree(child: ChildProcess, signal: "SIGTERM" | "SIGKILL"): void {
  if (child.pid === undefined) return;
  try {
    if (process.platform === "win32") spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).on("error", () => child.kill());
    else process.kill(-child.pid, signal);
  } catch { /* already gone */ }
}
