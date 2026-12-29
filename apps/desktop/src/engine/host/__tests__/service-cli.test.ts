import { type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { expect, it, onTestFinished, vi } from "vitest";
import { runInternalHost } from "../internal-launch";
import {
  manageHostService, runHostService, SERVICE_CONFIG_FILE, SERVICE_LOCK_FILE, SERVICE_STOP_FILE, SERVICE_USAGE, serviceSupervisor,
  type ServiceCliDeps,
} from "../service-cli";
import { hostServiceSpec, systemdUnit } from "../service-definition";
import { SERVICE_EXIT } from "../service-exit";
import { installService, type ServiceInstallDeps } from "../service-install";
import { installedServices } from "../service-inventory";
import { SERVICE_MARKER_FILE } from "../service-marker";
import { manageUnlockKey } from "../unlock-cli";
import { HOST_UNLOCK_FILE, type HostUnlockStoreDeps } from "../unlock-store";

const leave = vi.hoisted(() => vi.fn());
vi.mock("../linux-groups", async original => ({ ...await original<typeof import("../linux-groups")>(), enterServiceGroup: () => leave }));

// A Linux machine without systemd-creds: the key goes to the user-only file.
const store: HostUnlockStoreDeps = { platform: "linux", exists: () => false };

/** A Linux user session whose systemctl and loginctl calls are recorded and succeed. */
function systemd() {
  const calls: string[] = [], files = new Map<string, string | Buffer>();
  const install: ServiceInstallDeps = {
    platform: "linux", home: "/home/u", uid: 1000, user: "u", env: { XDG_RUNTIME_DIR: "/run/user/1000" },
    run(file, args) {
      calls.push([file.split("/").pop(), ...args].join(" "));
      return { status: 0, stdout: args.includes("--property=Linger") ? "yes\n" : "" };
    },
    writeFile: (file, data) => { files.set(file, data); },
    removeFile: file => { files.delete(file); },
  };
  return { install, calls, files };
}

async function profile() {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "zs-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "host"), phrase = randomUUID();
  const lines: string[] = [];
  const io = { out: (line: string) => lines.push(line), err: (line: string) => lines.push(line) };
  expect(await runInternalHost(["init", "--profile", root], { io, secret: async () => phrase })).toBe(0);
  const storeKey = () => manageUnlockKey(["store", "--profile", root], { io, secret: async () => phrase, store });
  return { root, lines, io, storeKey };
}

/** A host child that runs until it is stopped or told to exit. */
function fakeChild() {
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stderr: new PassThrough(),
    kill() { child.emit("exit", null, "SIGTERM"); return true; },
    unref() {},
  });
  return child;
}

it.skipIf(process.platform === "win32")("enables, reports and disables a host service, removing the stored key", async () => {
  const p = await profile();
  const s = systemd();
  const deps: ServiceCliDeps = { io: p.io, install: s.install, store, node: process.execPath, nodeVersion: async () => process.versions.node, launcher: __filename, tempRoots: [],
    stopHost: async () => false };
  const run = (...args: string[]) => manageHostService(args, deps);

  expect(await run("enable", "--profile")).toBe(SERVICE_EXIT.usage);
  expect(p.lines.pop()).toBe(SERVICE_USAGE);
  expect(await run("enable", "--profile", p.root)).toBe(1);
  expect(p.lines.pop()).toBe(`Store the unlock key first: zeros host unlock-key store --profile ${p.root}`);
  expect(await p.storeKey()).toBe(0);
  // A program in a temporary folder may be gone after a restart.
  expect(await manageHostService(["enable", "--profile", p.root], { ...deps, tempRoots: [join(__filename, "..")] })).toBe(1);
  expect(p.lines.pop()).toMatch(/outside a temporary folder/);
  // Windows can host only through Relay.
  expect(await manageHostService(["enable", "--profile", p.root], { ...deps, install: { ...s.install, platform: "win32" } }))
    .toBe(SERVICE_EXIT.usage);
  expect(p.lines.pop()).toMatch(/needs --relay/);

  expect(await run("enable", "--profile", p.root)).toBe(0);
  expect(p.lines.slice(-2)).toEqual(["Host service enabled. It starts this host now and whenever you sign in.",
    "Lingering is on, so it also runs before you sign in and after you sign out."]);
  const config = JSON.parse(readFileSync(join(p.root, SERVICE_CONFIG_FILE), "utf8"));
  expect(config).toMatchObject({ version: 1, relay: null, terminal: false, node: process.execPath, launcher: __filename });
  const [[unitFile, unit]] = [...s.files];
  expect(unitFile).toBe(`/home/u/.config/systemd/user/build.zeros.host.${config.profileId}.service`);
  expect(String(unit)).toContain(`"host" "service" "run" "--profile" "${p.root}"`);
  // A profile on a disk mounted after boot is not checked before the disk is there.
  expect(String(unit)).toContain(`RequiresMountsFor="${p.root}"`);
  expect(s.calls).toContain(`systemctl --user enable --now build.zeros.host.${config.profileId}.service`);

  expect(await run("status", "--profile", p.root)).toBe(0);
  expect(p.lines.pop()).toBe("Host service: enabled, not running.");
  expect(await run("stop", "--if-idle", "--profile", p.root)).toBe(0);
  expect(p.lines.pop()).toMatch(/not running/);
  expect(await run("stop", "--profile", p.root)).toBe(0);
  expect(p.lines.pop()).toBe("The host service is not running.");

  // An uninstall: whoever installs again finds the same computer.
  expect(await run("disable", "--keep-key", "--profile", p.root)).toBe(0);
  expect(p.lines.pop()).toBe("Host service disabled.");
  expect([HOST_UNLOCK_FILE, SERVICE_CONFIG_FILE].map(file => existsSync(join(p.root, file)))).toEqual([true, false]);
  expect(await run("enable", "--profile", p.root)).toBe(0);

  expect(await run("disable", "--profile", p.root)).toBe(0);
  expect(p.lines.pop()).toMatch(/^Host service disabled\. The stored unlock key was removed/);
  for (const file of [HOST_UNLOCK_FILE, SERVICE_CONFIG_FILE, SERVICE_MARKER_FILE]) expect(existsSync(join(p.root, file))).toBe(false);
  expect(s.files.size).toBe(0);
  expect(await run("status", "--profile", p.root)).toBe(0);
  expect(p.lines.pop()).toBe("No host service is enabled for this profile.");
});

it.runIf(process.platform === "linux")("installs, repairs and removes only the host's two memory drop-ins, keeping the original unit", async () => {
  const p = await profile(), s = systemd(), home = join(p.root, "home");
  let stale = false, refuse = false;
  const install: ServiceInstallDeps = {
    ...s.install, home, writeFile: undefined, removeFile: undefined,
    run(command, args) {
      const result = s.install.run!(command, args);
      if (args.includes("--property=NeedDaemonReload")) return { status: 0, stdout: stale ? "yes\n" : "no\n" };
      if (args.includes("daemon-reload") && refuse) return { status: 1, stdout: "" };
      return result;
    },
  };
  const run = async (verb: string) => {
    s.calls.length = 0;
    expect(await manageHostService([verb, "--profile", p.root], {
      io: p.io, install, store, node: process.execPath, launcher: __filename, tempRoots: [], stopHost: async () => false,
      inventory: { platform: "linux", home },
    })).toBe(0);
  };
  expect(await p.storeKey()).toBe(0);
  await run("enable");
  const config = JSON.parse(readFileSync(join(p.root, SERVICE_CONFIG_FILE), "utf8"));
  const spec = hostServiceSpec(p.root, config), unit = spec.label + ".service";
  const file = join(home, ".config/systemd/user", unit), drop = file + ".d/50-zeros-memory.conf";
  const divide = file + ".d/60-zeros-groups.conf", divided = "[Service]\nDelegate=memory\n";
  const policy = "[Service]\nOOMPolicy=continue\n", reload = "systemctl --user daemon-reload";
  expect(readFileSync(file, "utf8")).toBe(systemdUnit(spec));
  expect(readFileSync(file, "utf8")).not.toContain("OOMPolicy");
  expect(readFileSync(drop, "utf8")).toBe(policy);
  expect(readFileSync(divide, "utf8")).toBe(divided);
  expect(s.calls).toContain(reload);

  // An installation that has only the first of them.
  rmSync(divide);
  await run("start");
  expect(readFileSync(divide, "utf8")).toBe(divided);
  expect(s.calls.indexOf(reload)).toBeLessThan(s.calls.indexOf("systemctl --user restart " + unit));

  // Updating a previous installation and repairing a failed reload on the next start.
  rmSync(drop);
  refuse = true;
  await run("start");
  expect(readFileSync(drop, "utf8")).toBe(policy);
  expect(s.calls).toContain(reload);
  refuse = false;
  stale = true;
  await run("start");
  expect(s.calls).toContain(reload);
  expect(s.calls.indexOf(reload)).toBeLessThan(s.calls.indexOf("systemctl --user restart " + unit));
  stale = false;
  await run("start");
  expect(s.calls).not.toContain(reload);
  const edited = systemdUnit(spec).replace("RestartSec=30", "RestartSec=45");
  writeFileSync(file, edited);
  rmSync(drop);
  await run("start");
  expect(readFileSync(file, "utf8")).toBe(edited);
  expect(readFileSync(drop, "utf8")).toBe(policy);
  const other = file + ".d/60-local.conf";
  writeFileSync(other, "# Mine");
  await run("disable");
  expect([drop, divide].map(existsSync)).toEqual([false, false]);
  expect(readFileSync(other, "utf8")).toBe("# Mine");
  // An older version leaves the second behind when it is uninstalled. The next one installs over it and removes both.
  writeFileSync(divide, divided, { mode: 0o600 });
  expect(await p.storeKey()).toBe(0);
  await run("enable");
  await run("disable");
  expect([drop, divide].map(existsSync)).toEqual([false, false]);

  const custom = "[Service]\nOOMPolicy=stop\n";
  writeFileSync(drop, custom);
  writeFileSync(divide, custom);
  expect(await p.storeKey()).toBe(0);
  for (const verb of ["enable", "start", "disable"]) {
    await run(verb);
    expect([drop, divide].map(one => readFileSync(one, "utf8"))).toEqual([custom, custom]);
  }
});

it.skipIf(process.platform === "win32")("runs by itself on a Linux without systemd, with nothing of the person's shell, and is found again to stop and to update", async () => {
  const p = await profile(), files = new Map<string, string>(), launched: { argv: string[]; env: NodeJS.ProcessEnv }[] = [];
  expect(await p.storeKey()).toBe(0);
  const install: ServiceInstallDeps = { platform: "linux", systemd: false, home: "/home/u", uid: 1000, user: "u",
    env: { HOME: "/home/u", LANG: "C.UTF-8", PATH: "/home/u/bin", OPENAI_API_KEY: "planted", NODE_OPTIONS: "--require /x", NODE_EXTRA_CA_CERTS: "/ca.pem" },
    run: () => { throw new Error("nothing here to ask"); }, launch: (argv, env) => { launched.push({ argv, env }); },
    writeFile: (file, data) => { files.set(file, String(data)); }, removeFile: file => { files.delete(file); },
    readFile: file => { const text = files.get(file); if (text === undefined) throw new Error("ENOENT"); return text; } };
  const run = (...args: string[]) => manageHostService(args, { io: p.io, install, store, node: process.execPath, nodeVersion: async () => process.versions.node, launcher: __filename, tempRoots: [], stopHost: async () => false });
  expect(await run("enable", "--profile", p.root)).toBe(0);
  expect(p.lines.slice(-2)).toEqual(["Host service enabled. It runs now.", "This computer has no systemd, so nothing starts it after a restart. Start it again yourself then."]);
  const [unit] = files.keys(), argv = [expect.any(String), "--no-global-search-paths", expect.any(String), "host", "service", "run", "--profile", p.root];
  expect(launched).toEqual([{ argv, env: { PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", HOME: "/home/u", LANG: "C.UTF-8", NODE_EXTRA_CA_CERTS: "/ca.pem" } }]);
  // `zeros update` finds the services to stop and start by these files.
  const inventory = { platform: "linux" as const, home: "/home/u", readDir: () => [unit!.split("/").at(-1)!], readFile: (file: string) => files.get(file)! };
  expect(installedServices("build.zeros.host.", inventory)).toEqual([{ label: expect.stringMatching(/^build\.zeros\.host\./), argv }]);
  expect(await run("status", "--profile", p.root)).toBe(0);
  expect(p.lines.pop()).toBe("Host service: enabled, not running.");
  // As after a restart of the computer.
  expect(await run("start", "--profile", p.root)).toBe(0);
  expect(launched).toHaveLength(2);
  expect(launched[1]).toEqual(launched[0]);
  expect(await run("disable", "--profile", p.root)).toBe(0);
  expect(files.size).toBe(0);
  expect(() => installService({ label: "build.zeros.update.a", description: "x", program: "/n", args: [], workingDirectory: "/", logDirectory: "/", nightly: { hour: 2, minute: 0 } }, install)).toThrow("nothing can run at night");
});

it.skipIf(process.platform === "win32")("runs Node through a link to the same binary, so an upgrade that replaces the binary keeps the host service", async () => {
  const p = await profile();
  expect(await p.storeKey()).toBe(0);
  const s = systemd();
  // The versioned binary a package manager installs and the stable link it keeps pointing at the current one.
  const versioned = join(p.root, "..", "Cellar", "node"), bin = join(p.root, "..", "bin");
  mkdirSync(join(versioned, ".."), { recursive: true });
  mkdirSync(bin);
  writeFileSync(versioned, "");
  symlinkSync(versioned, join(bin, "node"));
  const deps: ServiceCliDeps = { io: p.io, install: s.install, store, node: versioned, nodeLinks: { searchPath: bin, runtime: "", major: 24 }, nodeVersion: async () => "24.0.0",
    launcher: __filename, tempRoots: [], stopHost: async () => false };
  expect(await manageHostService(["enable", "--profile", p.root], deps)).toBe(0);
  expect(JSON.parse(readFileSync(join(p.root, SERVICE_CONFIG_FILE), "utf8"))).toMatchObject({ node: join(bin, "node") });
  expect(await manageHostService(["status", "--profile", p.root], deps)).toBe(0);
  expect(p.lines.pop()).toBe("Host service: enabled, not running.");
  expect(await manageHostService(["status", "--profile", p.root], { ...deps, nodeVersion: async () => "26.0.0" })).toBe(0);
  expect(p.lines.pop()).toBe(`The service runs ${join(bin, "node")}, which now starts Node 26.0.0; it needs Node 24. ` +
    "Install Node 24, then run zeros host service enable again.");
  rmSync(versioned);
  expect(await manageHostService(["status", "--profile", p.root], deps)).toBe(0);
  expect(p.lines.pop()).toBe(`The service runs ${join(bin, "node")}, which no longer exists. Run zeros host service enable again.`);
});

it.skipIf(process.platform === "win32")("supervises one host per profile, stops on request and stays stopped after a permanent exit", async () => {
  const p = await profile();
  expect(await p.storeKey()).toBe(0);
  const s = systemd();
  const children: ReturnType<typeof fakeChild>[] = [], spawned: string[][] = [], log: string[] = [];
  const stopHost = async () => {
    children.at(-1)?.emit("exit", 0, null);
    return true;
  };
  const deps: ServiceCliDeps = { io: p.io, install: s.install, store, node: process.execPath, nodeVersion: async () => process.versions.node, launcher: __filename, tempRoots: [],
    stopHost, wait: ms => new Promise(resolve => setTimeout(resolve, ms / 50)) };
  expect(await manageHostService(["enable", "--profile", p.root], deps)).toBe(0);
  const waits: number[] = [];
  const supervise = () => runHostService(p.root, {
    platform: "linux", pollMs: 20, drainMs: 1000, log: line => log.push(line), stopHost,
    sleep: async ms => { waits.push(ms); },
    spawn: (file, args) => {
      spawned.push([file, ...args]);
      const child = fakeChild();
      children.push(child);
      return child as unknown as ChildProcess;
    },
  });

  const first = supervise();
  await expect.poll(() => children.length).toBe(1);
  // The child loads the stored key itself and never prompts.
  expect(spawned[0]).toEqual([process.execPath, "--no-global-search-paths", __filename, "host", "start", "--profile", p.root, "--stored-unlock"]);
  expect(serviceSupervisor(p.root)).toMatchObject({ pid: process.pid });
  // A second logon, or a manual run, leaves the running one alone.
  expect(await supervise()).toBe(SERVICE_EXIT.stopped);
  expect(log).toContain("stopped: another supervisor is already running this host");
  expect(children).toHaveLength(1);

  expect(await manageHostService(["status", "--profile", p.root], deps)).toBe(0);
  expect(p.lines.pop()).toBe(`Host service: enabled, running (supervisor process ${process.pid}).`);
  // The automatic updater must not fall back to a forced stop.
  expect(await manageHostService(["stop", "--if-idle", "--profile", p.root], deps)).toBe(1);
  expect(serviceSupervisor(p.root)).toMatchObject({ pid: process.pid });
  expect(existsSync(join(p.root, SERVICE_STOP_FILE))).toBe(false);
  // What an app asks in that very moment counts as work too: a person's update asks for ten seconds, one that nobody pressed for once.
  const asked: string[] = [], pauses: number[] = [];
  const refusing = { ...deps, wait: async (ms: number) => { pauses.push(ms); }, admin: (async (_root: string, request: { op: string }) => {
    asked.push(request.op);
    return request.op === "status" ? { ok: true, status: { bootId: "boot" } } : { ok: false, reason: "not-available" };
  }) as unknown as ServiceCliDeps["admin"] };
  expect(await manageHostService(["stop", "--if-idle", "--by-itself", "--profile", p.root], refusing)).toBe(1);
  expect([asked.splice(0), pauses.splice(0)]).toEqual([["status", "stop-if-idle"], []]);
  expect(await manageHostService(["stop", "--if-idle", "--profile", p.root], refusing)).toBe(1);
  expect(p.lines.pop()).toBe("Update deferred. The host is busy or could not confirm it is idle.");
  expect(pauses.reduce((sum, ms) => sum + ms, 0)).toBe(10_000);
  expect(asked.filter(op => op === "stop-if-idle")).toHaveLength(pauses.length + 1);
  expect(serviceSupervisor(p.root)).toMatchObject({ pid: process.pid });
  leave.mockClear();
  // Even when the host does not answer, the request reaches the supervisor, which stops the host itself.
  expect(await manageHostService(["stop", "--profile", p.root], { ...deps, stopHost: async () => false })).toBe(0);
  expect(p.lines.pop()).toMatch(/^Host service stopped\./);
  expect(await first).toBe(SERVICE_EXIT.stopped);
  expect(leave).toHaveBeenCalledOnce();
  expect(log).toContain("stop requested");
  expect(serviceSupervisor(p.root)).toBeNull();
  expect(existsSync(join(p.root, SERVICE_STOP_FILE))).toBe(false);
  expect(existsSync(join(p.root, SERVICE_LOCK_FILE))).toBe(false);

  // A permanent exit is recorded, and the next start (as at the next boot) stays stopped without running the host.
  const second = supervise();
  await expect.poll(() => children.length).toBe(2);
  children[1]!.emit("exit", SERVICE_EXIT.unlockUnavailable, null);
  expect(await second).toBe(SERVICE_EXIT.unlockUnavailable);
  expect(existsSync(join(p.root, SERVICE_MARKER_FILE))).toBe(true);
  expect(await supervise()).toBe(SERVICE_EXIT.unlockUnavailable);
  expect(children).toHaveLength(2);
  expect(await manageHostService(["status", "--profile", p.root], deps)).toBe(0);
  expect(p.lines.pop()).toMatch(/^Stopped at .*: The stored unlock key cannot be used\. To start it again: zeros host unlock-key store/);
  expect(log.join("\n")).not.toMatch(/[0-9a-f]{64}/);

  // Every permanent code stops the supervisor and is recorded; systemd keeps the code, so it does not restart it either.
  for (const code of [SERVICE_EXIT.usage, SERVICE_EXIT.relayRoomGone, SERVICE_EXIT.needsSignIn, SERVICE_EXIT.ended,
    SERVICE_EXIT.unlockUnavailable, SERVICE_EXIT.needsAttention]) {
    expect(await manageHostService(["start", "--profile", p.root], deps)).toBe(0);
    const before = children.length;
    const run = supervise();
    await expect.poll(() => children.length).toBe(before + 1);
    children.at(-1)!.emit("exit", code, null);
    expect(await run).toBe(code);
    expect(JSON.parse(readFileSync(join(p.root, SERVICE_MARKER_FILE), "utf8"))).toMatchObject({ code });
  }

  // A failure, a crash or "retry later" restarts the host after a growing wait, and writes no marker.
  expect(await manageHostService(["start", "--profile", p.root], deps)).toBe(0);
  waits.length = 0;
  const before = children.length;
  const retrying = supervise();
  for (const [i, exit] of [[SERVICE_EXIT.retryLater, null], [SERVICE_EXIT.failed, null], [null, "SIGKILL"], [SERVICE_EXIT.retryLater, null]].entries()) {
    await expect.poll(() => children.length).toBe(before + i + 1);
    children.at(-1)!.emit("exit", ...exit);
  }
  await expect.poll(() => children.length).toBe(before + 5);
  expect(waits).toEqual([30_000, 60_000, 120_000, 240_000]);
  expect(existsSync(join(p.root, SERVICE_MARKER_FILE))).toBe(false);
  children.at(-1)!.emit("exit", 0, null);
  expect(await retrying).toBe(SERVICE_EXIT.stopped);
});

it("hands over from the Windows logon task to a detached supervisor without a window", async () => {
  const spawned: { file: string; args: string[]; options: unknown }[] = [];
  const code = await runHostService("C:\\Users\\u\\host", {
    platform: "win32", log: () => {},
    spawn: (file, args, options) => {
      spawned.push({ file, args, options });
      return { unref() {} } as unknown as ChildProcess;
    },
  });
  expect(code).toBe(SERVICE_EXIT.stopped);
  expect(spawned).toHaveLength(1);
  expect(spawned[0]!.args.slice(-5)).toEqual(["service", "run", "--profile", "C:\\Users\\u\\host", "--detached"]);
  expect(spawned[0]!.options).toMatchObject({ detached: true, stdio: "ignore", windowsHide: true });
});

it.skipIf(process.platform === "win32")("sets the updater up with a host service of a managed installation, and says how to retry when it can't", async () => {
  const p = await profile(), s = systemd(), install = join(p.root, "..", "install");
  mkdirSync(join(install, "build-1"), { recursive: true });
  writeFileSync(join(install, "zeros.cjs"), "");
  expect(await p.storeKey()).toBe(0);
  const deps: ServiceCliDeps = { io: p.io, install: s.install, store, node: process.execPath, launcher: join(install, "zeros.cjs"), tempRoots: [], stopHost: async () => false, inventory: { platform: "linux", home: "/nowhere" } };
  expect(await manageHostService(["enable", "--profile", p.root], deps)).toBe(0);
  expect(p.lines).toContain("The updater is set up too. It runs when you sign in and once at night, and ends by itself.");
  expect([...s.files.keys()].filter(file => file.includes("build.zeros.update.")).map(file => file.split(".").pop())).toEqual(["service", "timer"]);
  expect(await manageHostService(["disable", "--profile", p.root], deps)).toBe(0);
  expect(s.files.size).toBe(0);
  const failing = { ...s.install, run: (file: string, args: readonly string[]) => args.some(arg => arg.endsWith(".timer")) ? { status: 1, stdout: "" } : s.install.run!(file, args) };
  expect(await p.storeKey()).toBe(0);
  expect(await manageHostService(["enable", "--profile", p.root], { ...deps, install: failing })).toBe(0);
  expect(p.lines.some(line => line.startsWith("Automatic updates could not be set up."))).toBe(true);
});
