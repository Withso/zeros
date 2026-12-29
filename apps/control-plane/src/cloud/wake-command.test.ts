import { afterEach, describe, expect, it, vi } from "vitest";
import { PIN, PREVIOUS, UNFINISHED, closeMachines, machine, token } from "./__fixtures__/wake-machine.js";
import { WORKER_OFF_COMMAND } from "./checkpoint.js";
import { wakeWorkerCommand } from "./lifecycle.js";

afterEach(closeMachines);

const settings = (sha256: string) => ({ CLOUD_V2_RUNTIME_SHA256: sha256, ZEROS_WORKSPACE_ID: "fixture" });
const TOKEN = "home/.config/zeros/worker-token", ENV = "home/.config/zeros/worker.env";
/** The one command of a wake's first try. `start`: how many stops came before this start. */
const wake = (letter: string, start: number, options: { keep?: true; publicKeys?: readonly string[] } = {}) => wakeWorkerCommand({
  token: token(letter), number: String(start * 2), sha256: PIN, bootEnv: settings(PIN), watchdog: false, publicKeys: options.publicKeys,
  ...(options.keep ? { kept: { sha256: PREVIOUS, bootEnv: settings(PREVIOUS) } } : {}) });
/** The two commands' sign-in, as every later try delivers it. */
const later = (start: number) => String(start * 2 + 1);

describe("a wake's one command", () => {
  it("touches one page of each file before the lock, even with two starts and a stalled read", async () => {
    const f = machine();
    f.watchReads();
    f.hold("lock"); f.hold("read");
    const lock = f.exec("exec 9</opt/zeros/runtime/.install.lock; flock -x 9; systemctl lock");
    await f.began("lock");
    const first = f.exec(wake("a", 1)), second = f.exec(wake("a", 1));
    try {
      await vi.waitFor(() => expect(f.read("reads")?.trim().split("\n").sort()).toEqual(
        ["cache", "cache", "node", "node", "worker.mjs", "worker.mjs"]), { timeout: 2000 });
      expect(f.starts()).toBe(0);
    } finally { f.letGo("lock"); await lock; }
    try {
      await vi.waitFor(() => expect(f.starts()).toBe(1), { timeout: 2000 });
      const answers = await Promise.all([first, second]);
      expect(answers.map(answer => answer.exitCode)).toEqual([0, 0]);
      expect(answers.map(answer => answer.stdout).sort()).toEqual(["zeros-wake-running-pin\n", "zeros-wake-started-pin\n"]);
      expect(f.starts()).toBe(1);
    } finally { f.letGo("read"); }
  }, 5000);

  it.each(["missing", "unreadable"] as const)("leaves the normal start alone with %s files", async problem => {
    const f = machine();
    f.watchReads(problem);
    expect(await f.exec(wake("a", 1))).toEqual({ exitCode: 0, stdout: "zeros-wake-started-pin\n" });
    await f.settled();
    expect(f.read("reads")).toContain("node");
    expect(f.startedWith()).toBe(token("a"));
  });

  it("signs in and starts a worker whose runtime is in place, with nothing asked of systemd before the start", async () => {
    const f = machine();
    expect(await f.exec(wake("a", 3))).toEqual({ exitCode: 0, stdout: "zeros-wake-started-pin\n" });
    expect(f.startedWith()).toBe(token("a"));
    expect(f.read(ENV)).toBe(`CLOUD_V2_RUNTIME_SHA256=${PIN}\nZEROS_WORKSPACE_ID=fixture\nCLOUD_V2_FAST_WAKE_ENABLED=true\n`);
    expect(f.calls().slice(0, 2)).toEqual(["reset-failed zeros-worker.service", "restart zeros-worker.service"]);
    await f.settled();
    expect([f.has("active"), f.has("enabled")]).toEqual([true, true]);
  });

  it("starts the previous release with its own settings, never one version with the other's", async () => {
    const f = machine({ runtime: "previous" });
    expect((await f.exec(wake("a", 1, { keep: true }))).stdout).toBe("zeros-wake-started-kept\n");
    expect(f.read(ENV)).toBe(`CLOUD_V2_RUNTIME_SHA256=${PREVIOUS}\nZEROS_WORKSPACE_ID=fixture\nCLOUD_V2_FAST_WAKE_ENABLED=true\n`);
    const current = machine();
    expect((await current.exec(wake("a", 1, { keep: true }))).stdout).toBe("zeros-wake-started-pin\n");
    expect(current.read(ENV)).toBe(`CLOUD_V2_RUNTIME_SHA256=${PIN}\nZEROS_WORKSPACE_ID=fixture\nCLOUD_V2_FAST_WAKE_ENABLED=true\n`);
  });

  it.each([
    ["the previous release may not be kept", { runtime: "previous" }, {}, () => {}],
    ["the release is staged beside the previous one", { runtime: "previous" }, { keep: true }, f => f.stage(PIN)],
    ["the unit changed", {}, {}, f => f.write("etc/systemd/system/zeros-worker.service", "older\n")],
    ["the verification keys changed", {}, { publicKeys: "other" }, () => {}],
    ["an update's private settings are still there", {}, {}, f => f.write("opt/zeros/worker-runtime.env", "private\n")],
    ["the machine has no runtime at all", {}, {}, f => f.empty()],
  ] as [string, Parameters<typeof machine>[0], { keep?: true; publicKeys?: "other" }, (f: ReturnType<typeof machine>) => void][])(
    "writes nothing, starts nothing and says so when %s", async (_name, options, input, change) => {
      const f = machine({ ...options, ...(input.publicKeys ? { publicKeys: ["older"] } : {}) });
      f.write(TOKEN, "before"); change(f);
      const keys = input.publicKeys ? [(await import("node:crypto")).generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString()] : undefined;
      expect(await f.exec(wake("a", 1, { ...(input.keep ? { keep: true } : {}), publicKeys: keys }))).toEqual({ exitCode: 0, stdout: "zeros-wake-install\n" });
      expect(f.read(TOKEN)).toBe("before");
      expect(f.calls()).toEqual([]);
    });

  it("leaves a worker alone when the same command arrives again, and starts it when it does not run", async () => {
    const f = machine();
    await f.exec(wake("a", 1)); await f.settled();
    expect((await f.exec(wake("a", 1))).stdout).toBe("zeros-wake-running-pin\n");
    expect(f.starts()).toBe(1);
    await f.exec(WORKER_OFF_COMMAND);
    expect((await f.exec(wake("a", 1))).stdout.split("\n")).toContain("zeros-wake-started-pin");
    expect(f.starts()).toBe(2);
    expect(f.has("active")).toBe(true);
  });

  it("starts the worker again when an earlier try wrote the sign-in but never reached the start", async () => {
    const f = machine();
    // A worker still running from before, on the sign-in it read then.
    f.write(TOKEN, token("z")); await f.exec("systemctl restart zeros-worker.service");
    f.fail("restart zeros-worker.service");
    expect((await f.exec(wake("a", 1))).exitCode).not.toBe(0);
    f.mend("restart zeros-worker.service");
    expect((await f.exec(wake("a", 1))).stdout.split("\n")).toContain("zeros-wake-started-pin");
    expect(f.startedWith()).toBe(token("a"));
  });

  it("signs in again when the machine carries this number for another sign-in, as a copy of a machine does", async () => {
    const f = machine();
    await f.exec(wake("b", 1)); await f.settled();
    expect((await f.exec(wake("a", 1))).stdout).toBe("zeros-wake-started-pin\n");
    expect(f.startedWith()).toBe(token("a"));
  });

  it("waits for an install or another sign-in to finish", async () => {
    const f = machine();
    f.write("home/holding");
    const holder = f.exec("exec 9</opt/zeros/runtime/.install.lock; flock -x 9; : > /home/user/held; while [ -e /home/user/holding ]; do sleep 0.02; done; echo let go >> /home/user/order");
    await vi.waitFor(() => expect(f.has("home/held")).toBe(true));
    const command = f.exec(wake("a", 1));
    await new Promise(resolve => setTimeout(resolve, 300));
    expect([f.calls(), f.read(TOKEN)]).toEqual([[], null]);
    await f.exec("rm /home/user/holding");
    await holder;
    expect((await command).stdout).toBe("zeros-wake-started-pin\n");
  });

  it("does nothing when a later sign-in is already there: of the same start, or of a later one", async () => {
    const f = machine();
    await f.signIn("b", false, later(1));
    expect(await f.exec(wake("a", 1))).toEqual({ exitCode: 0, stdout: "zeros-wake-late\n" });
    expect((await f.exec(wake("c", 2))).stdout.split("\n")).toContain("zeros-wake-started-pin");
    for (const late of [wake("a", 1), wake("a", 0)]) expect((await f.exec(late)).stdout).toBe("zeros-wake-late\n");
    expect(f.startedWith()).toBe(token("c"));
    expect(f.starts()).toBe(2);
  });

  it.each(["", "not a number\n", "99999\n", "5 started\n"])("never lets the number block the two commands (%j)", async number => {
    const f = machine();
    f.write("home/.config/zeros/sign-in-number", number);
    expect((await f.signIn("b", false, later(1))).exitCode).toBe(0);
    expect(f.startedWith()).toBe(token("b"));
    expect(f.read("home/.config/zeros/sign-in-number")).toBe("3\n");
    expect((await f.exec(wake("c", 2))).stdout.split("\n")).toContain("zeros-wake-started-pin");
  });

  it.each(["", "not a number\n", "-1\n", `${"9".repeat(25)}\n`])("starts although the number on the machine cannot be read (%j)", async number => {
    const f = machine();
    f.write("home/.config/zeros/sign-in-number", number);
    expect(await f.exec(wake("a", 1))).toEqual({ exitCode: 0, stdout: "zeros-wake-started-pin\n" });
    expect(f.read("home/.config/zeros/sign-in-number")).toBe("2 started\n");
  });

  it("says when an earlier start left its services unfinished", async () => {
    const f = machine();
    f.write("home/.config/zeros/services-pending");
    expect((await f.exec(wake("a", 1))).stdout.split("\n")).toEqual([UNFINISHED, "zeros-wake-started-pin", ""]);
  });

  it("refuses a sign-in, a number or a setting it could not quote safely", () => {
    const input = { token: token("a"), number: "2", sha256: PIN, bootEnv: settings(PIN), watchdog: false };
    expect(() => wakeWorkerCommand({ ...input, token: "zw2w_'; rm -rf / #" })).toThrow("Invalid worker token");
    expect(() => wakeWorkerCommand({ ...input, number: "2; true" })).toThrow("Invalid sign-in number");
    expect(() => wakeWorkerCommand({ ...input, sha256: "x" })).toThrow("Invalid runtime sha256");
    expect(() => wakeWorkerCommand({ ...input, kept: { sha256: PREVIOUS, bootEnv: { OTHER: "x" } } })).toThrow("Invalid worker boot setting");
  });
});
