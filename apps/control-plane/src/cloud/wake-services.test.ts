import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WORKER_OFF_COMMAND } from "./checkpoint.js";
import { deliverWorkerTokenCommand } from "./lifecycle.js";
import { WORKER_UNIT, WORKER_WATCHDOG_SERVICE, WORKER_WATCHDOG_TIMER, installRuntimeCommand } from "./runtime.js";

const token = (letter: string) => `zw2w_${letter.repeat(43)}`;
const ENABLE = "enable zeros-worker.service", TIMER = "enable --now zeros-worker-watchdog.timer";
const UNFINISHED = "zeros-services-unfinished";
const machines: { close(): Promise<void> }[] = [];
afterEach(async () => { for (const machine of machines.splice(0)) await machine.close(); });

/** A resumed machine that has the runtime: real bash and the real install lock, and a systemctl that keeps state.
 * A stop switched its worker off. `hold` keeps a systemctl call from finishing until it is let go. */
function machine(options: { watchdog?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "zeros-wake-services-")), at = (name: string) => join(root, name);
  const sha256 = createHash("sha256").update("fixture").digest("hex"), runtime = at(`opt/zeros/runtime/${sha256}`);
  for (const dir of ["bin", "etc/systemd/system", "etc/profile.d", "run", "home/.config/zeros", `opt/zeros/runtime/${sha256}`]) mkdirSync(at(dir), { recursive: true });
  for (const file of ["opt/zeros/runtime/.install.lock", `opt/zeros/runtime/${sha256}/.complete`]) writeFileSync(at(file), "");
  symlinkSync(runtime, at("opt/zeros/worker"));
  writeFileSync(at("log"), "");
  const unit = (name: string) => at(`etc/systemd/system/${name}`);
  if (options.watchdog) { writeFileSync(unit("zeros-worker-watchdog.service"), WORKER_WATCHDOG_SERVICE); writeFileSync(unit("zeros-worker-watchdog.timer"), WORKER_WATCHDOG_TIMER); }
  writeFileSync(at("bin/sudo"), '#!/bin/bash\n[ "$1" = -n ] && shift\nexec "$@"\n', { mode: 0o755 });
  writeFileSync(at("bin/systemctl"), ["#!/bin/bash", `cd ${root}`, 'echo "$*" >> log',
    'while [ -e "hold $*" ]; do sleep 0.02; done', '[ ! -e "fail $*" ] || exit 1', 'case "$*" in',
    '  "is-active zeros-worker.service") cat active 2>/dev/null || { echo inactive; exit 3; } ;;',
    '  "is-enabled --quiet zeros-worker.service") [ -e enabled ] ;;',
    '  "restart zeros-worker.service") cp home/.config/zeros/worker-token started-with; echo active > active ;;',
    '  "stop zeros-worker.service") rm -f active ;;',
    `  "${ENABLE}") touch enabled ;;`, '  "disable zeros-worker.service") rm -f enabled ;;',
    '  "is-enabled --quiet zeros-worker-watchdog.timer"|"is-active --quiet zeros-worker-watchdog.timer") [ -e timer-on ] ;;',
    `  "${TIMER}") touch timer-on ;;`, '  "disable --now zeros-worker-watchdog.timer") rm -f timer-on ;;', "esac", ""].join("\n"), { mode: 0o755 });
  // Units and the profile travel as base64, so their own paths stay as they are.
  const local = (command: string) => command.replaceAll("/opt/zeros", at("opt/zeros")).replaceAll("/etc/systemd/system", at("etc/systemd/system"))
    .replaceAll("/etc/profile.d", at("etc/profile.d")).replaceAll("/home/user", at("home")).replaceAll("/run/zeros", at("run/zeros"));
  /** As Boat's exec: it answers once the command ended and nothing holds its output any more. */
  const exec = (command: string) => new Promise<{ exitCode: number | null; stdout: string }>((resolve, reject) => {
    const child = spawn("bash", ["-c", local(command)], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, PATH: `${at("bin")}:${process.env.PATH}` } });
    let stdout = "";
    child.stdout.on("data", chunk => { stdout += String(chunk); }); child.stderr.resume();
    child.once("error", reject); child.once("close", exitCode => resolve({ exitCode, stdout }));
  });
  // The unit and profile a runtime install left. The install itself runs in runtime.test.ts, and never here.
  writeFileSync(unit("zeros-worker.service"), WORKER_UNIT);
  writeFileSync(at("etc/profile.d/zeros-worker.sh"), 'export PATH="/opt/zeros/worker/bin:$PATH"\n');
  writeFileSync(at("bin/curl"), "#!/bin/bash\nexit 1\n", { mode: 0o755 });
  const calls = () => readFileSync(at("log"), "utf8").trim().split("\n").filter(Boolean);
  const has = (name: string) => existsSync(at(name));
  const f = {
    exec, calls, has, unit: (name: string) => existsSync(unit(name)), write: (name: string, value = "") => writeFileSync(at(name), value),
    hold: (call: string) => writeFileSync(at(`hold ${call}`), ""), letGo: (call: string) => rmSync(at(`hold ${call}`)),
    fail: (call: string) => writeFileSync(at(`fail ${call}`), ""), mend: (call: string) => rmSync(at(`fail ${call}`)),
    install: (watchdog: boolean | "later") => exec(installRuntimeCommand({ sha256, url: `https://r2.example.test/bucket/${sha256}.tar.gz?X-Amz-Signature=abc` }, { restart: false, watchdog })),
    signIn: (letter: string, watchdog = true) => exec(deliverWorkerTokenCommand(token(letter), { ZEROS_WORKSPACE_ID: "fixture" }, { watchdog })),
    startedWith: () => readFileSync(at("started-with"), "utf8"),
    began: (call: string) => vi.waitFor(() => expect(calls()).toContain(call), { timeout: 5_000 }),
    /** Every process of this machine has ended, detached ones too. */
    settled: () => vi.waitFor(() => expect(spawnSync("pgrep", ["-f", root], { encoding: "utf8" }).stdout).toBe(""), { timeout: 10_000 }),
    close: async () => { for (const call of [ENABLE, TIMER, "is-active zeros-worker.service"]) rmSync(at(`hold ${call}`), { force: true }); await f.settled(); rmSync(root, { recursive: true, force: true }); },
  };
  machines.push(f);
  return f;
}

describe("a wake's services with CLOUD_V2_FAST_WAKE_ENABLED", () => {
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
