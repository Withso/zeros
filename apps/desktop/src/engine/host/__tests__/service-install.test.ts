import { describe, expect, it } from "vitest";
import type { ServiceSpec } from "../service-definition";
import { installedServices } from "../service-inventory";
import { installService, keepRunning, lingering, serviceState, startService, systemdUserProblem, uninstallService, type ServiceInstallDeps } from "../service-install";

const label = "build.zeros.host.2b7e1f0c-6a4d-4c51-9a0e-3f8d2b6c1e7a";
const spec: ServiceSpec = {
  label, description: "Zeros host", program: "/usr/bin/node", args: ["/opt/zeros/zeros.cjs", "host", "service", "run"],
  workingDirectory: "/srv/host", logDirectory: "/srv/host/logs",
};

type Answer = { status: number; stdout?: string; stderr?: string };

function fake(platform: NodeJS.Platform, answers: Record<string, Answer | Answer[]> = {}, env: NodeJS.ProcessEnv = {}) {
  const calls: string[] = [], files = new Map<string, string | Buffer>(), removed: string[] = [], slept: number[] = [], traced: string[] = [];
  const deps: ServiceInstallDeps = {
    platform, home: "/home/u", uid: 501, user: "u", env,
    run(file, args) {
      const call = [file.split(/[\\/]/).pop(), ...args].join(" ");
      calls.push(call);
      const entry = Object.entries(answers).find(([prefix]) => call.startsWith(prefix))?.[1];
      // A list answers successive calls in turn, then repeats its last answer.
      const answer = Array.isArray(entry) ? (entry.length > 1 ? entry.shift()! : entry[0]!) : entry ?? { status: 0 };
      return { status: answer.status, stdout: answer.stdout ?? "", stderr: answer.stderr ?? "" };
    },
    sleep: ms => { slept.push(ms); },
    trace: line => { traced.push(line); },
    writeFile: (file, data) => { files.set(file, data); },
    removeFile: file => { removed.push(file); },
  };
  return { deps, calls, files, removed, slept, traced };
}

describe("installing a per-user service", () => {
  it("loads a LaunchAgent for the signed-in user, replacing an older one", () => {
    const f = fake("darwin");
    installService(spec, f.deps);
    expect([...f.files.keys()]).toEqual([`/home/u/Library/LaunchAgents/${label}.plist`]);
    expect(f.calls).toEqual([`launchctl bootout gui/501/${label}`, `launchctl bootstrap gui/501 /home/u/Library/LaunchAgents/${label}.plist`]);
    const running = fake("darwin", { "launchctl print": { status: 0, stdout: "gui/501/x = {\n\tstate = running\n" } });
    expect(serviceState(label, running.deps)).toEqual({ installed: true, running: true });
    const stopped = fake("darwin", { "launchctl print": { status: 0, stdout: "gui/501/x = {\n\tstate = not running\n" } });
    startService(label, stopped.deps);
    expect(stopped.calls).toEqual([`launchctl print gui/501/${label}`, `launchctl kickstart gui/501/${label}`]);
    // Already running, as just started by its manager: nothing to do, and never a kill.
    startService(label, running.deps);
    expect(running.calls).toEqual([`launchctl print gui/501/${label}`, `launchctl print gui/501/${label}`]);
  });

  it("retries a LaunchAgent start launchd refuses while the job stays loaded, starting it once and never killing it", () => {
    const loaded = { status: 0, stdout: "gui/501/x = {\n\tstate = not running\n" };
    const busy = fake("darwin", {
      "launchctl print": loaded,
      "launchctl kickstart": [{ status: 37, stderr: "Operation already in progress" }, { status: 37 }, { status: 37 }, { status: 0 }],
    });
    startService(label, busy.deps);
    const kicks = busy.calls.filter(call => call.startsWith("launchctl kickstart"));
    expect(kicks).toEqual(Array(4).fill(`launchctl kickstart gui/501/${label}`));
    expect(busy.calls.some(call => / -k |bootout|bootstrap/.test(call))).toBe(false);
    expect(busy.slept).toEqual([2000, 2000, 2000]);
    // Every launchctl call is reported, with the refusal's own words.
    expect(busy.traced[1]).toBe(`launchctl kickstart gui/501/${label}: exit 37: Operation already in progress`);
    expect(busy.traced).toHaveLength(busy.calls.length);

    // A job launchd no longer has is loaded again, which starts it.
    const gone = fake("darwin", { "launchctl print": [{ status: 113 }, { status: 0, stdout: "\tstate = running\n" }] });
    startService(label, gone.deps);
    expect(gone.calls).toEqual([`launchctl print gui/501/${label}`, `launchctl bootstrap gui/501 /home/u/Library/LaunchAgents/${label}.plist`,
      `launchctl print gui/501/${label}`]);

    // One it keeps refusing is unloaded and loaded again; one that never starts fails within the start budget.
    const stuck = fake("darwin", { "launchctl print": loaded, "launchctl kickstart": { status: 5 } });
    expect(() => startService(label, stuck.deps)).toThrow(/could not be started/);
    expect(stuck.calls.filter(call => call.startsWith("launchctl kickstart")).length).toBeLessThanOrEqual(30);
    expect(stuck.calls).toContain(`launchctl bootout gui/501/${label}`);
    expect(stuck.calls.some(call => call.includes(" -k "))).toBe(false);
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

  it("lets an account's services go on after it signs out, asks nobody, and believes only what the system says afterwards", () => {
    const account = (allowed: boolean, on = false) => {
      const calls: string[] = [], deps: ServiceInstallDeps = { platform: "linux", user: "u", env: { XDG_RUNTIME_DIR: "/run/user/1000" }, run: (file, args) => {
        calls.push([file, ...args].join(" "));
        if (args.includes("show-user")) return { status: 0, stdout: on ? "yes\n" : "no\n" };
        on ||= allowed;
        return { status: 0, stdout: "" };
      } };
      return { calls, keep: () => keepRunning(deps) };
    };
    const own = account(true);
    expect([own.keep(), own.keep()]).toEqual([true, true]);
    expect(own.calls.filter(call => call.includes("enable-linger"))).toEqual(["/usr/bin/loginctl --no-ask-password enable-linger u"]);
    expect(account(false).keep()).toBe(false);
    const before = account(true, true);
    expect(before.keep()).toBe(true);
    expect(before.calls).toHaveLength(1);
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

  it("starts every task without a window where the program for it lies beside Node, and reads it back as before", () => {
    const install = "C:\\Users\\a b\\.local-zeros\\install", node = `${install}\\node.exe`, launcher = `${install}\\zeros.cjs`;
    const host: ServiceSpec = { ...spec, program: node, args: ["--no-global-search-paths", launcher, "host", "service", "run", "--profile", "C:\\h x\\"], workingDirectory: "C:\\h x", logDirectory: "C:\\h x\\logs" };
    const updater: ServiceSpec = { ...host, args: ["--no-global-search-paths", launcher, "update", "--automatic"], nightly: { hour: 3, minute: 5 } };
    for (const made of [host, updater]) for (const present of [true, false]) {
      const f = fake("win32", {}, { SystemRoot: "C:\\Windows" });
      installService(made, { ...f.deps, exists: file => present && file === `${install}\\zeros-start.exe` });
      const text = ([...f.files.values()][0] as Buffer).subarray(2).toString("utf16le");
      const [command, args] = [/<Command>(.*)<\/Command>/, /<Arguments>(.*)<\/Arguments>/].map(part => part.exec(text)![1]!.replaceAll("&quot;", "\""));
      expect(command).toBe(`"${install}\\${present ? "zeros-start" : "node"}.exe"`);
      expect(args!.endsWith(" --detached")).toBe(present);
      expect(installedServices("build.zeros.", { platform: "win32", run: () => ({ status: 0, stdout: `${label}\t${command}\t${args}\r\n` }) }))
        .toEqual([{ label, argv: [node, ...made.args] }]);
    }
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
