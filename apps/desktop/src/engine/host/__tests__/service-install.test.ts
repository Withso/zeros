import { describe, expect, it } from "vitest";
import type { ServiceSpec } from "../service-definition";
import { installService, lingering, serviceState, startService, systemdUserProblem, uninstallService, type ServiceInstallDeps } from "../service-install";

const label = "build.zeros.host.2b7e1f0c-6a4d-4c51-9a0e-3f8d2b6c1e7a";
const spec: ServiceSpec = {
  label, description: "Zeros host", program: "/usr/bin/node", args: ["/opt/zeros/zeros.cjs", "host", "service", "run"],
  workingDirectory: "/srv/host", logDirectory: "/srv/host/logs",
};

function fake(platform: NodeJS.Platform, answers: Record<string, { status: number; stdout?: string }> = {}, env: NodeJS.ProcessEnv = {}) {
  const calls: string[] = [], files = new Map<string, string | Buffer>(), removed: string[] = [];
  const deps: ServiceInstallDeps = {
    platform, home: "/home/u", uid: 501, user: "u", env,
    run(file, args) {
      const call = [file.split(/[\\/]/).pop(), ...args].join(" ");
      calls.push(call);
      const answer = Object.entries(answers).find(([prefix]) => call.startsWith(prefix))?.[1] ?? { status: 0 };
      return { status: answer.status, stdout: answer.stdout ?? "" };
    },
    writeFile: (file, data) => { files.set(file, data); },
    removeFile: file => { removed.push(file); },
  };
  return { deps, calls, files, removed };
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
