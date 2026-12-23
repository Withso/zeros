import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

/** Kernel memory of a space's processes that isn't files: what somebody who takes a great many of anything has much of. */
const kernelMemory = group => { try { return Number(/^slab_unreclaimable (\d+)$/m.exec(readFileSync(join(group, "memory.stat"), "utf8"))?.[1] ?? 0); } catch { return 0; } };

/** Runs while a space is open. `path`: the group that all of them are in. */
export async function guardAccount(path, spaces, { ended }) {
  const child = spawn("/usr/bin/python3", ["-I", "-S", join(dirname(fileURLToPath(import.meta.url)), "guard.py"), path], { stdio: ["pipe", "pipe", "ignore"], env: { PATH: "/usr/bin:/bin" } });
  child.stdin.on("error", () => {});
  let ready;
  const started = new Promise((done, fail) => { ready = done; child.once("close", () => fail(Error("The guard ended."))); child.once("error", fail); });
  createInterface({ input: child.stdout }).on("line", line => {
    if (line === "ready") return ready();
    void (async () => {
      const [worst] = [...spaces].sort((a, b) => kernelMemory(b.group) - kernelMemory(a.group));
      if (worst) { spaces.delete(worst); await worst.end(); }
      child.stdin.write("\n");
      if (worst) ended(worst, "account-full");
    })();
  });
  await started;
  return { stop: () => child.kill("SIGKILL") };
}
