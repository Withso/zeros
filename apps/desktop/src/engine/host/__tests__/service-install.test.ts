import { describe, expect, it } from "vitest";
import type { ServiceSpec } from "../service-definition";
import { installService, lingering, serviceState, startService, systemdUserProblem, uninstallService, type ServiceInstallDeps } from "../service-install";

const label = "build.zeros.host.2b7e1f0c-6a4d-4c51-9a0e-3f8d2b6c1e7a";
const spec: ServiceSpec = {
  label, description: "Zeros host", program: "/usr/bin/node", args: ["/opt/zeros/zeros.cjs", "host", "service", "run"],
  workingDirectory: "/srv/host", logDirectory: "/srv/host/logs",
};

type Answer = { status: number; stdout?: string };

function fake(platform: NodeJS.Platform, answers: Record<string, Answer | Answer[]> = {}, env: NodeJS.ProcessEnv = {}) {
  const calls: string[] = [], files = new Map<string, string | Buffer>(), removed: string[] = [], slept: number[] = [];
  const deps: ServiceInstallDeps = {
    platform, home: "/home/u", uid: 501, user: "u", env,
    run(file, args) {
      const call = [file.split(/[\\/]/).pop(), ...args].join(" ");
      calls.push(call);
      const entry = Object.entries(answers).find(([prefix]) => call.startsWith(prefix))?.[1];
      // A list answers successive calls in turn, then repeats its last answer.
      const answer = Array.isArray(entry) ? (entry.length > 1 ? entry.shift()! : entry[0]!) : entry ?? { status: 0 };
      return { status: answer.status, stdout: answer.stdout ?? "" };
    },
    sleep: ms => { slept.push(ms); },
    writeFile: (file, data) => { files.set(file, data); },
    removeFile: file => { removed.push(file); },
  };
  return { deps, calls, files, removed, slept };
}

describe("installing a per-user service", () => {
  it("loads a LaunchAgent for the signed-in user, replacing an older one", () => {
    const f = fake("darwin");
    installService(spec, f.deps);
    expect([...f.files.keys()]).toEqual([`/home/u/Library/LaunchAgents/${label}.plist`]);
    expect(f.calls).toEqual([`launchctl bootout gui/501/${label}`, `launchctl bootstrap gui/501 /home/u/Library/LaunchAgents/${label}.plist`]);
    const running = fake("darwin", { "launchctl print": { status: 0, stdout: "gui/501/x = {\n\tstate = running\n" } });
    expect(serviceState(label, running.deps)).toEqual({ installed: true, running: true });
    startService(label, f.deps);
    expect(f.calls.at(-1)).toBe(`launchctl kickstart -k gui/501/${label}`);
  });

  it("retries a LaunchAgent start that launchd refuses while the last run ends, loading it again if it was unloaded", () => {
    const busy = fake("darwin", { "launchctl kickstart": [{ status: 37 }, { status: 113 }, { status: 0 }], "launchctl print": [{ status: 0 }, { status: 113 }] });
    startService(label, busy.deps);
    expect(busy.calls).toEqual([
      `launchctl kickstart -k gui/501/${label}`, `launchctl print gui/501/${label}`,
      `launchctl kickstart -k gui/501/${label}`, `launchctl print gui/501/${label}`,
      `launchctl bootstrap gui/501 /home/u/Library/LaunchAgents/${label}.plist`,
      `launchctl kickstart -k gui/501/${label}`,
    ]);
    expect(busy.slept).toEqual([1000, 1000]);
    const refused = fake("darwin", { "launchctl kickstart": { status: 5 } });
    expect(() => startService(label, refused.deps)).toThrow(/could not be started/);
    expect(refused.calls.filter(call => call.startsWith("launchctl kickstart"))).toHaveLength(10);
  });

  it("enables a systemd user unit, and explains a missing user session instead of failing obscurely", () => {
    expect(() => installService(spec, fake("linux").deps)).toThrow(/XDG_RUNTIME_DIR is not set/);
    const noManager = fake("linux", { "systemctl --user show-environment": { status: 1 } }, { XDG_RUNTIME_DIR: "/run/user/501" });
    expect(systemdUserProblem(noManager.deps)).toMatch(/user manager is not reachable/);
    const f = fake("linux", {}, { XDG_RUNTIME_DIR: "/run/user/501" });
    installService(spec, f.deps);
    expect([...f.files.keys()]).toEqual([`/home/u/.config/systemd/user/${label}.service`]);
    expect(f.calls).toEqual([
      "systemctl --user show-environment", "systemctl --user daemon-reload",
      `systemctl --user reset-failed ${label}.service`, `systemctl --user enable --now ${label}.service`,
    ]);
    expect(lingering(fake("linux", { loginctl: { status: 0, stdout: "yes\n" } }).deps)).toBe(true);
    expect(lingering(fake("linux", { loginctl: { status: 0, stdout: "no\n" } }).deps)).toBe(false);
  });

  it("waits for a user manager that is still starting, as just after enable-linger", () => {
    const runtime = { XDG_RUNTIME_DIR: "/run/user/501" };
    const starting = fake("linux", { "systemctl --user show-environment": [{ status: 1 }, { status: 1 }, { status: 0 }] }, runtime);
    installService(spec, starting.deps);
    expect(starting.calls.filter(call => call.endsWith("show-environment"))).toHaveLength(3);
    expect(starting.calls.at(-1)).toBe(`systemctl --user enable --now ${label}.service`);
    expect(starting.slept.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(1_000);

    // Still unreachable after the wait: with lingering on, say it is starting rather than missing.
    const slow = fake("linux", { "systemctl --user show-environment": { status: 1 }, loginctl: { status: 0, stdout: "yes\n" } }, runtime);
    expect(systemdUserProblem(slow.deps)).toMatch(/still starting.*retry/);
    expect(slow.slept.reduce((a, b) => a + b, 0)).toBe(10_000);
    const absent = fake("linux", { "systemctl --user show-environment": { status: 1 }, loginctl: { status: 0, stdout: "no\n" } }, runtime);
    expect(systemdUserProblem(absent.deps)).toMatch(/user manager is not reachable/);
  });

  it("creates a logon task from a UTF-16 definition it then deletes, and starts it", () => {
    const win: ServiceSpec = { ...spec, program: "C:\\node\\node.exe", workingDirectory: "C:\\h", logDirectory: "C:\\h\\logs" };
    const f = fake("win32", {}, { SystemRoot: "C:\\Windows", USERDOMAIN: "HOST" });
    installService(win, f.deps);
    const [file, data] = [...f.files.entries()][0]!;
    expect(file).toBe(`C:\\h\\logs\\${label}.task.xml`);
    expect((data as Buffer).subarray(0, 2)).toEqual(Buffer.from([0xff, 0xfe]));
    expect((data as Buffer).subarray(2).toString("utf16le")).toContain("<UserId>HOST\\u</UserId>");
    expect(f.removed).toEqual([file]);
    expect(f.calls).toEqual([`schtasks.exe /Create /TN ${label} /XML ${file} /F`, `schtasks.exe /Run /TN ${label}`]);
  });

  it("removes what it installed, and reports when nothing was", () => {
    const f = fake("linux", { "systemctl --user is-enabled": { status: 1 } }, { XDG_RUNTIME_DIR: "/run/user/501" });
    expect(uninstallService(label, f.deps)).toBe(false);
    expect(f.removed).toEqual([`/home/u/.config/systemd/user/${label}.service`]);
    const w = fake("win32", { "schtasks.exe /Query": { status: 0, stdout: "\"\\x\",\"N/A\",\"Ready\"" } });
    expect(uninstallService(label, w.deps)).toBe(true);
    expect(w.calls.at(-1)).toBe(`schtasks.exe /Delete /TN ${label} /F`);
  });
});
