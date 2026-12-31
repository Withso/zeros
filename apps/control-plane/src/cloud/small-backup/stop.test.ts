import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { backupCommand, StopBackups } from "./stop.js";

const pin = "a".repeat(64), claim = { id: "00000000-0000-4000-8000-000000000001", pin };
const workspace = { id: "00000000-0000-4000-8000-000000000002", stopGeneration: "3" };
const api = "https://cloud.invalid";
afterEach(() => vi.useRealTimers());

function setup() {
  const reserve = vi.fn(async (): Promise<typeof claim | null> => claim);
  const exec = vi.fn(async (_id: string, _command: string, _seconds: number, _signal?: AbortSignal) =>
    ({ stdout: "small-backup saved 400 1\n", exitCode: 0, timedOut: false }));
  const log = vi.fn();
  const report = vi.fn(async () => ({ live: 3, megabytes: 41, expired: 1, pending: 0, retired: 7 }));
  const backups = new StopBackups({ reserve, report }, exec, api, async () => true, log);
  return { exec, reserve, report, log, backups, run: () => backups.run(workspace, "bx") };
}

it("issues no machine command without a live claim", async () => {
  const f = setup();
  f.reserve.mockResolvedValue(null);
  await f.run();
  expect(f.exec).not.toHaveBeenCalled();
});

it("lets a queued wake go immediately, even while the transport ignores abort", async () => {
  const f = setup();
  f.exec.mockImplementation(() => new Promise(() => {}));
  const run = f.run();
  await vi.waitFor(() => expect(f.exec).toHaveBeenCalledOnce());
  f.backups.wake("another");
  const signal = f.exec.mock.calls[0]![3]!;
  expect(signal.aborted).toBe(false);
  f.backups.wake(workspace.id);
  await run;
  expect(signal.aborted).toBe(true);
  expect(f.log).toHaveBeenCalledWith(expect.stringContaining("result=wake"));
});

it("bounds a stuck transport and logs only fixed fields", async () => {
  const f = setup();
  vi.useFakeTimers({ toFake: ["setTimeout", "performance"] });
  const deadline = new AbortController();
  const stub = vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => {
    expect(ms).toBe(5000);
    setTimeout(() => deadline.abort(), ms);
    return deadline.signal;
  });
  try {
    f.exec.mockImplementationOnce(() => new Promise(() => {}));
    const run = f.run();
    await vi.advanceTimersByTimeAsync(5001);
    await run;
    expect(f.log).toHaveBeenCalledWith(expect.stringContaining("result=timeout"));
  } finally { stub.mockRestore(); vi.useRealTimers(); }
  f.exec.mockResolvedValueOnce({ stdout: "private/path", exitCode: 0, timedOut: false });
  await f.run();
  expect(JSON.stringify(f.log.mock.calls)).not.toContain("private");
  await f.run();
  expect(f.log).toHaveBeenCalledWith(expect.stringMatching(/result=saved bytes=400 omitted=1/));
});

it.runIf(process.platform === "linux")("checks the installed release and service under the install lock before starting the helper", () => {
  const root = mkdtempSync(join(tmpdir(), "backup-stop-"));
  try {
    const runtime = join(root, "runtime", pin);
    mkdirSync(runtime, { recursive: true });
    symlinkSync(runtime, join(root, "worker"));
    writeFileSync(join(root, "runtime/.install.lock"), "");
    writeFileSync(join(runtime, ".complete"), "");
    writeFileSync(join(runtime, "small-backup.mjs"), 'console.log("ran")');
    const service = 'systemctl() { case "$1" in is-enabled) echo "$ENABLE" ;; is-active) echo "$ACTIVE" ;; esac; }; export -f systemctl; ';
    const run = (enable: string, active: string, sha = pin) => execFileSync("bash", ["-c",
      service + backupCommand({ ...claim, pin: sha }, api, 4400).replaceAll("/opt/zeros", root)], {
      encoding: "utf8", stdio: "pipe", env: { PATH: root + ":" + process.env.PATH, ENABLE: enable, ACTIVE: active } });
    expect(run("disabled", "inactive")).toBe("ran\n");
    for (const [enabled, active] of [["enabled", "inactive"], ["disabled", "active"], ["", ""]] as const)
      expect(() => run(enabled, active)).toThrow();
    expect(() => run("disabled", "inactive", "b".repeat(64))).toThrow();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it("says once a day how much is stored and removes nothing", async () => {
  const f = setup(), day = 86_400_000;
  for (const now of [0, 1, day - 1, day]) await f.backups.report(now);
  expect(f.report).toHaveBeenCalledTimes(2);
  expect(f.log).toHaveBeenCalledWith("[cloud-v2] small backups stored live=3 expired=1 megabytes=41 replaced=7 unfinished=0");
});
