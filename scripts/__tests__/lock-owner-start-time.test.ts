import { spawn } from "node:child_process";
import { afterEach, expect, it, vi } from "vitest";

// macOS answers a process's start time with ps. A waiter classifies the same
// owner many times a second, so it asks once per owner for a few seconds.
const ps = vi.hoisted(() => ({ calls: 0 }));
vi.mock("node:child_process", async load => {
  const real = await load<typeof import("node:child_process")>();
  return {
    ...real,
    execFileSync: ((file: string, args: readonly string[], options: object) => {
      if (file === "/usr/sbin/sysctl") return "boot-a\n";
      if (file === "/bin/ps") {
        ps.calls++;
        return new Date(Date.now() - 60_000).toString() + "\n";
      }
      return real.execFileSync(file, args, options);
    }) as typeof real.execFileSync,
  };
});

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
afterEach(() => { Object.defineProperty(process, "platform", platform); });

it("asks ps for a live owner's start time at most once in five seconds", async () => {
  Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
  const { ownerAlive } = await import("../exclusive-file-lock.mjs");
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  await new Promise(resolve => child.once("spawn", resolve));
  const owner = { pid: child.pid, token: "other", at: Date.now(), machineBoot: "boot-a", started: null };
  for (let i = 0; i < 10; i++) expect(ownerAlive(owner)).toBe(true);
  expect(ps.calls).toBe(1);
  child.kill("SIGKILL");
  await new Promise(resolve => child.once("exit", resolve));
  expect(ownerAlive(owner)).toBe(false);
  expect(ps.calls).toBe(1);
});
