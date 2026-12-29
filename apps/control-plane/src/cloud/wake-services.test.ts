import { afterEach, describe, expect, it } from "vitest";
import { ENABLE, TIMER, UNFINISHED, closeMachines, machine, token } from "./__fixtures__/wake-machine.js";
import { WORKER_OFF_COMMAND } from "./checkpoint.js";
import { deliverWorkerTokenCommand } from "./lifecycle.js";

afterEach(closeMachines);

describe("a wake's services with CLOUD_V2_FAST_WAKE_ENABLED", () => {
  it("reports a failed restart without leaking command output", async () => {
    const f = machine();
    f.fail("restart zeros-worker.service");
    const at = performance.now();
    const result = await f.signIn("a");
    const elapsed = performance.now() - at;
    expect(elapsed).toBeGreaterThanOrEqual(4_400);
    expect(elapsed).toBeLessThan(7_000);
    expect(f.calls().filter(call => call === "restart zeros-worker.service")).toHaveLength(6);
    expect(result.stdout.trim().split("\n")).toEqual([...[2, 3, 4, 5, 6].map(n => `zeros-restart-retry-${n}-1`), "zeros-restart-failed-1"]);
    expect(f.starts()).toBe(0);
  }, 10_000);

  it("starts the worker before anything is switched on, and answers while systemd still holds that up", async () => {
    const f = machine();
    f.hold(ENABLE); f.hold(TIMER);
    expect((await f.install("later")).exitCode).toBe(0);
    // The check of a runtime that is in place asks systemd nothing.
    expect(f.calls()).toEqual([]);
    expect(await f.signIn("a")).toEqual({ exitCode: 0, stdout: "zeros-worker-started\n" });
    expect(f.has("active")).toBe(true);
    expect(f.startedWith()).toBe(token("a"));
    expect(f.has("enabled")).toBe(false);
    await f.began(ENABLE);
    f.letGo(ENABLE); f.letGo(TIMER); await f.settled();
    expect([f.has("active"), f.has("enabled"), f.has("timer-on")]).toEqual([true, true, true]);
    // The order is the change: a call that moves before the restart makes every wake wait for it again.
    expect(f.calls()).toEqual(["reset-failed zeros-worker.service", "restart zeros-worker.service",
      "is-active zeros-worker.service", "is-enabled --quiet zeros-worker.service", ENABLE, "is-active zeros-worker.service", "is-enabled --quiet zeros-worker.service",
      "daemon-reload", "try-restart zeros-worker-watchdog.timer", "is-enabled --quiet zeros-worker-watchdog.timer", TIMER, "is-active --quiet zeros-worker-watchdog.timer"]);
  });

  it("switches nothing on twice: a worker still switched on, and a watchdog the provider started itself", async () => {
    const f = machine({ watchdog: true });
    f.write("enabled"); f.write("timer-on");
    await f.signIn("a"); await f.settled();
    expect(f.calls().filter(call => /^(enable|disable|daemon-reload)/.test(call))).toEqual([]);
    expect((await f.signIn("b")).stdout).not.toContain(UNFINISHED);
  });

  it.each([["the worker", ENABLE], ["the watchdog", TIMER]])("starts when switching on %s fails, and the next wake says so and tries again", async (_name, call) => {
    const f = machine();
    f.fail(call);
    expect(await f.signIn("a")).toEqual({ exitCode: 0, stdout: "zeros-worker-started\n" });
    await f.settled();
    expect(f.has("active")).toBe(true);
    f.mend(call);
    expect((await f.signIn("b")).stdout.split("\n")).toContain(UNFINISHED);
    await f.settled();
    expect([f.has("enabled"), f.has("timer-on")]).toEqual([true, true]);
    expect((await f.signIn("c")).stdout).not.toContain(UNFINISHED);
  });

  it("switches on a worker that systemd is about to start again", async () => {
    const f = machine();
    f.hold("is-active zeros-worker.service");
    await f.signIn("a"); f.write("active", "activating\n");
    f.letGo("is-active zeros-worker.service"); await f.settled();
    expect(f.has("enabled")).toBe(true);
  });

  it("removes a watchdog that is turned off, after the start", async () => {
    const f = machine({ watchdog: true });
    f.write("timer-on");
    await f.install("later");
    expect(f.unit("zeros-worker-watchdog.timer")).toBe(true);
    await f.signIn("a", false); await f.settled();
    expect([f.unit("zeros-worker-watchdog.timer"), f.unit("zeros-worker-watchdog.service"), f.has("timer-on")]).toEqual([false, false, false]);
    expect(f.calls().indexOf("disable --now zeros-worker-watchdog.timer")).toBeGreaterThan(f.calls().indexOf("restart zeros-worker.service"));
  });

  describe("a stop while the worker is being switched on", () => {
    // Without the watchdog's units a stop takes no lock, as when it stops waiting for one after five seconds.
    it("leaves the worker switched off when the stop does not wait", async () => {
      const f = machine();
      f.hold(ENABLE); await f.signIn("a", false); await f.began(ENABLE);
      await f.exec(WORKER_OFF_COMMAND);
      f.letGo(ENABLE); await f.settled();
      expect([f.has("active"), f.has("enabled")]).toEqual([false, false]);
    });

    it("leaves the worker switched off when the stop waits for the lock", async () => {
      const f = machine({ watchdog: true });
      f.hold(ENABLE); await f.signIn("a"); await f.began(ENABLE);
      const stop = f.exec(WORKER_OFF_COMMAND);
      await new Promise(resolve => setTimeout(resolve, 300));
      expect(f.calls()).not.toContain("stop zeros-worker.service");
      f.letGo(ENABLE); await stop; await f.settled();
      expect([f.has("active"), f.has("enabled")]).toEqual([false, false]);
    });

    it("never switches on a worker that was stopped first, though its sign-in is still there", async () => {
      const f = machine();
      f.hold("is-active zeros-worker.service"); await f.signIn("a", false);
      await f.exec(WORKER_OFF_COMMAND);
      f.letGo("is-active zeros-worker.service"); await f.settled();
      expect(f.calls()).not.toContain(ENABLE);
      expect(f.has("enabled")).toBe(false);
    });

    it("leaves the next start switched on, whatever the earlier one still had to do", async () => {
      const f = machine();
      f.hold(ENABLE); await f.signIn("a", false); await f.began(ENABLE);
      await f.exec(WORKER_OFF_COMMAND);
      const next = f.signIn("b", false);
      await new Promise(resolve => setTimeout(resolve, 100));
      f.letGo(ENABLE); await next; await f.settled();
      expect(f.startedWith()).toBe(token("b"));
      expect([f.has("active"), f.has("enabled")]).toEqual([true, true]);
    });
  });
});

it("delivers byte for byte as before without the switch", () => {
  const b64 = (value: string) => Buffer.from(value).toString("base64"), dir = "/home/user/.config/zeros";
  expect(deliverWorkerTokenCommand(token("a"), { ZEROS_WORKSPACE_ID: "fixture" })).toBe(
    `(exec 9</opt/zeros/runtime/.install.lock && flock -x 9 && umask 077 && mkdir -p ${dir} && chmod 700 ${dir} && ` +
    "sudo -n rm -f /opt/zeros/worker-runtime.env && " +
    `printf %s '${b64("ZEROS_WORKSPACE_ID=fixture\n")}' | base64 -d > ${dir}/worker.env.tmp && mv -f ${dir}/worker.env.tmp ${dir}/worker.env && ` +
    `printf %s '${b64(token("a"))}' | base64 -d > ${dir}/worker-token.tmp && mv -f ${dir}/worker-token.tmp ${dir}/worker-token && ` +
    "(systemctl is-enabled --quiet zeros-worker.service || sudo -n systemctl enable zeros-worker.service >/dev/null 2>&1 || true) && " +
    "(sudo -n systemctl reset-failed zeros-worker.service >/dev/null 2>&1 || true) && " +
    "(sudo -n systemctl restart zeros-worker.service || true))");
});
