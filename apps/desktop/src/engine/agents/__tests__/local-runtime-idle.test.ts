import { once } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { LocalRuntimeClocks, stopIdleRuntime } from "../local-runtime-idle";
import { spawnStdioAgent } from "../adapters/shared/stdio-process";

afterEach(() => { vi.useRealTimers(); });

it("invalidates a slow proof on work, even if that work ends before the proof returns", async () => {
  vi.useFakeTimers();
  const clocks = new LocalRuntimeClocks();
  const retire = vi.fn();
  let resolve!: (value: boolean) => void;
  const first = new Promise<boolean>(done => { resolve = done; });
  clocks.arm("chat", () => true, vi.fn(async () => true).mockReturnValueOnce(first), retire);
  await vi.advanceTimersByTimeAsync(1_800_000);
  clocks.changed("chat");
  resolve(true);
  await vi.advanceTimersByTimeAsync(1_799_999);
  expect(retire).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(retire).toHaveBeenCalledOnce();
});

it("observes elapsed wall time after sleep and lets a send on wake win", async () => {
  vi.useFakeTimers();
  const clocks = new LocalRuntimeClocks();
  const retire = vi.fn();
  for (const id of ["idle", "sending"])
    clocks.arm(id, () => true, async () => true, () => retire(id));
  vi.setSystemTime(Date.now() + 3_600_000);
  clocks.cancel("sending");
  await vi.advanceTimersByTimeAsync(60_000);
  expect(retire.mock.calls).toEqual([["idle"]]);
});

it("bounds the wait for a lost exit event", async () => {
  vi.useFakeTimers();
  const stopped = stopIdleRuntime(() => new Promise(() => {}));
  await vi.advanceTimersByTimeAsync(10_000);
  await expect(stopped).resolves.toBeUndefined();
});

it.skipIf(process.platform === "win32")("ends only the idle provider's process tree", async () => {
  const launch = () => spawnStdioAgent({
    command: process.execPath, cwd: process.cwd(),
    args: ["-e", `
      const child = require("node:child_process").spawn(process.execPath,
        ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      process.on("SIGTERM", () => {});
      child.on("exit", () => process.exit(0));
      console.log(child.pid);
    `],
  });
  const first = launch(), sibling = launch();
  try {
    const pids = await Promise.all([first, sibling].map(async p => Number((await once(p.child.stdout!, "data"))[0])));
    expect(pids.every(pid => pid > 1)).toBe(true);
    await stopIdleRuntime(() => first.stop());
    for (const pid of [first.child.pid!, pids[0]!]) expect(() => process.kill(pid, 0)).toThrow();
    for (const pid of [sibling.child.pid!, pids[1]!]) expect(() => process.kill(pid, 0)).not.toThrow();
  } finally {
    await Promise.all([first.stop(), sibling.stop()]);
  }
});
