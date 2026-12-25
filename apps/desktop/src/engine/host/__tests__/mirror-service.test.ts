import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { expect, it, onTestFinished } from "vitest";
import { MIRROR_CONNECTED, MIRROR_INTERRUPTED, MIRROR_RESUMED, MIRROR_SYNCING, MIRROR_WAITING, STOP_ON_STDIN_CLOSE } from "../../../cli-cloud";
import {
  manageMirrorService, MIRROR_NOT_CONNECTED, MIRROR_READY_FILE, MIRROR_SERVICE_USAGE, MIRROR_SERVING, MIRROR_SERVING_LIMIT_MS, MIRROR_SERVING_MS,
  mirrorServiceFolder,
  mirrorServiceLabel, mirrorServiceSpec, runMirrorService, type MirrorServiceDeps,
} from "../mirror-service";
import { systemdUnit, windowsTaskXml } from "../service-definition";
import { SERVICE_EXIT } from "../service-exit";
import type { ServiceInstallDeps } from "../service-install";
import { SERVICE_MARKER_FILE } from "../service-marker";
import { runningSupervisor, SERVICE_LOCK_FILE, SERVICE_STOP_FILE } from "../service-runner";

const LEASE = "zd-1/0123456789ab", OTHER_LEASE = "zd-2/0123456789ab";

/** A Linux user session whose systemctl and loginctl calls are recorded and succeed. */
function systemd() {
  const calls: string[] = [], files = new Map<string, string | Buffer>();
  const install: ServiceInstallDeps = {
    platform: "linux", home: "/home/u", uid: 1000, user: "u", env: { XDG_RUNTIME_DIR: "/run/user/1000" },
    run(file, args) {
      calls.push([file.split("/").pop(), ...args].join(" "));
      return { status: 0, stdout: args.includes("--property=Linger") ? "no\n" : "" };
    },
    writeFile: (file, data) => { files.set(file, data); },
    removeFile: file => { files.delete(file); },
  };
  return { install, calls, files };
}

function setup() {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ms-")));
  onTestFinished(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, "home"), parent = join(base, "mirrors"), vault = join(home, ".zeros-cli-dev");
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(vault, { mode: 0o700 });
  mkdirSync(parent);
  const workspaceId = randomUUID(), accountId = randomUUID(), folder = join(parent, "web");
  /** What a foreground `connect` leaves: the folder's metadata and the login's sealed record of it. */
  const mirrored = (at: string, lease = LEASE) => {
    mkdirSync(join(at, ".zeros-sync"), { recursive: true, mode: 0o700 });
    writeFileSync(join(at, ".zeros-sync", "root.json"), JSON.stringify({ version: 1, workspaceId, accountId }));
    const key = createHash("sha256").update(JSON.stringify([accountId, workspaceId, at])).digest("hex");
    writeFileSync(join(vault, `${lease.replace("/", "-")}.mirror-${key}.sealed`), "sealed", { mode: 0o600 });
  };
  mirrored(folder);
  const lines: string[] = [], removedKeys: string[] = [];
  const io = { out: (line: string) => lines.push(line), err: (line: string) => lines.push(line) };
  const s = systemd();
  let stored: () => boolean = () => true;
  const deps: MirrorServiceDeps = {
    io, install: s.install, home, node: process.execPath, launcher: __filename, tempRoots: [],
    storedKey: () => stored(), removeKey: async (_home, name) => { removedKeys.push(name); return true; },
    wait: ms => new Promise(resolve => setTimeout(resolve, ms / 50)), nodeLinks: { major: 24 }, nodeVersion: async () => "24.0.0",
  };
  const label = mirrorServiceLabel(workspaceId, folder), dir = mirrorServiceFolder(home, label);
  const run = (verb: string, ...extra: string[]) => manageMirrorService([verb, "--cloud", workspaceId, ...extra, "--folder", folder], deps);
  return {
    base, home, parent, folder, workspaceId, lines, s, deps, label, dir, run, mirrored, removedKeys,
    setStored: (value: boolean | (() => boolean)) => { stored = typeof value === "function" ? value : () => value; },
  };
}

it.skipIf(process.platform === "win32")("refuses a mirror whose metadata is a link or not a small file", async () => {
  const m = setup();
  const marker = join(m.folder, ".zeros-sync", "root.json"), real = join(m.base, "root.json");
  renameSync(marker, real);
  symlinkSync(real, marker);
  expect(await m.run("enable", "--preview", LEASE)).toBe(1);
  expect(m.lines.pop()).toMatch(/is not a Cloud mirror of this workspace for this CLI login/);
  rmSync(marker);
  writeFileSync(marker, " ".repeat(65_537));
  expect(await m.run("enable", "--preview", LEASE)).toBe(1);
  rmSync(marker);
  renameSync(real, marker);
  expect(await m.run("enable", "--preview", LEASE)).toBe(0);
});

/** A mirror child that runs until its stdin closes, as `connect --service` does with the stop flag, or it is told to exit. */
function fakeChild() {
  const child = Object.assign(new EventEmitter(), {
    pid: process.pid, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), signals: [] as (string | undefined)[],
    kill(signal?: string) { child.signals.push(signal); child.emit("exit", null, signal ?? "SIGTERM"); return true; },
    unref() {},
  });
  child.stdin.on("finish", () => child.emit("exit", 0, null));
  return child;
}

it.skipIf(process.platform === "win32")("enables, reports and disables a mirror service, keeping its registration and removing an unused key", async () => {
  const m = setup();
  expect(await manageMirrorService(["enable", "--cloud", m.workspaceId, "--folder", m.folder], m.deps)).toBe(SERVICE_EXIT.usage);
  expect(m.lines.pop()).toBe(MIRROR_SERVICE_USAGE);
  expect(await manageMirrorService(["enable", "--cloud", m.workspaceId, "--preview", LEASE, "--folder", "relative"], m.deps)).toBe(SERVICE_EXIT.usage);
  // Never a folder the mirror has not connected once: the service only resumes.
  const fresh = join(m.parent, "new");
  expect(await manageMirrorService(["enable", "--cloud", m.workspaceId, "--preview", LEASE, "--folder", fresh], m.deps)).toBe(1);
  expect(m.lines.pop()).toBe(`${fresh} is not a Cloud mirror of this workspace for this CLI login. ` +
    `Connect it once first: zeros connect --cloud ${m.workspaceId} --preview ${LEASE} --folder ${fresh}`);
  mkdirSync(fresh);
  expect(await manageMirrorService(["enable", "--cloud", randomUUID(), "--preview", LEASE, "--folder", m.folder], m.deps)).toBe(1);
  expect(m.lines.pop()).toMatch(/is not a Cloud mirror of this workspace for this CLI login\. Connect it once first/);
  expect(await m.run("enable", "--preview", OTHER_LEASE)).toBe(1);
  expect(m.lines.pop()).toMatch(/is not a Cloud mirror of this workspace for this CLI login/);
  m.setStored(false);
  expect(await m.run("enable", "--preview", LEASE)).toBe(1);
  expect(m.lines.pop()).toBe(`Store the CLI login key first: zeros login unlock-key store --preview ${LEASE}`);
  // A disable that removes the key between the first check and the write leaves nothing enabled.
  let checks = 0;
  m.setStored(() => ++checks === 1);
  expect(await m.run("enable", "--preview", LEASE)).toBe(1);
  expect(m.lines.pop()).toBe(`Store the CLI login key first: zeros login unlock-key store --preview ${LEASE}`);
  expect(existsSync(join(m.dir, "service.json"))).toBe(false);
  m.setStored(true);
  expect(await manageMirrorService(["enable", "--cloud", m.workspaceId, "--preview", LEASE, "--folder", m.folder],
    { ...m.deps, tempRoots: [m.base] })).toBe(1);
  // A mirror folder that a cleaned temporary folder could take away.
  expect(m.lines.pop()).toMatch(/^Choose a mirror folder outside the temporary folder/);

  expect(await m.run("enable", "--preview", LEASE)).toBe(0);
  expect(m.lines.slice(-2)).toEqual(["Mirror service enabled. It keeps this Cloud mirror running now and whenever you sign in.",
    "It ends when you sign out. To keep it running, also after a restart: loginctl enable-linger"]);
  expect(m.label).toMatch(/^build\.zeros\.mirror\.[0-9a-f]{32}$/);
  const [[unitFile, unit]] = [...m.s.files];
  expect(unitFile).toBe(`/home/u/.config/systemd/user/${m.label}.service`);
  expect(String(unit)).toContain(`"mirror" "service" "run" "--label" "${m.label}"\n`);
  expect(String(unit)).toContain(`RequiresMountsFor="${m.folder}"\n`);
  expect(String(unit)).toContain(`WorkingDirectory=${m.dir}\n`);
  const config = JSON.parse(readFileSync(join(m.dir, "service.json"), "utf8"));
  expect(config).toMatchObject({ version: 1, workspaceId: m.workspaceId, folder: m.folder, lease: LEASE });
  expect(statSync(m.dir).mode & 0o077).toBe(0);

  // Another Dev preview for the same mirror replaces the definition, not the service.
  m.mirrored(m.folder, OTHER_LEASE);
  expect(await m.run("enable", "--preview", OTHER_LEASE)).toBe(0);
  expect(JSON.parse(readFileSync(join(m.dir, "service.json"), "utf8"))).toMatchObject({ id: config.id, lease: OTHER_LEASE });

  expect(await m.run("status")).toBe(MIRROR_NOT_CONNECTED);
  expect(m.lines.pop()).toBe("Mirror service: enabled, not running, not connected.");

  // A second mirror of the same login keeps the key until the last service that uses it is disabled.
  const second = join(m.parent, "docs");
  m.mirrored(second, OTHER_LEASE);
  expect(await manageMirrorService(["enable", "--cloud", m.workspaceId, "--preview", OTHER_LEASE, "--folder", second], m.deps)).toBe(0);
  expect(await m.run("disable")).toBe(0);
  expect(m.lines.slice(-2)).toEqual(["Kept the stored CLI login key: another service uses it.",
    "Mirror service disabled. The mirror stays registered and its folder is kept. " +
    `To end it: zeros disconnect --cloud ${m.workspaceId} --preview ${OTHER_LEASE}`]);
  expect(m.removedKeys).toEqual([]);
  expect(existsSync(join(m.dir, "service.json"))).toBe(false);
  expect(await manageMirrorService(["disable", "--cloud", m.workspaceId, "--folder", second], m.deps)).toBe(0);
  expect(m.lines.at(-2)).toBe("Removed the stored CLI login key, since no other service uses it. " +
    `Store it again with zeros login unlock-key store --preview ${OTHER_LEASE} if something else needs it.`);
  expect(m.removedKeys).toEqual([OTHER_LEASE.replace("/", "-")]);
  expect(m.s.files.size).toBe(0);
  expect(m.s.calls.some(call => call.includes("disconnect"))).toBe(false);
});

it.skipIf(process.platform === "win32")("names a connect of this folder that runs outside the service instead of starting one that would wait", async () => {
  const m = setup();
  // The lock a foreground `connect` holds on the mirror's record while it runs, owned here by a live process.
  const accountId = JSON.parse(readFileSync(join(m.folder, ".zeros-sync", "root.json"), "utf8")).accountId as string;
  const key = createHash("sha256").update(JSON.stringify([accountId, m.workspaceId, m.folder])).digest("hex");
  const lock = join(m.home, ".zeros-cli-dev", `${LEASE.replace("/", "-")}.mirror-${key}.lock`);
  const owner = process.ppid;
  writeFileSync(lock, JSON.stringify({ pid: owner }), { mode: 0o600 });
  const busy = `A zeros connect for this folder is running in process ${owner}. Stop it first.`;
  expect(await m.run("enable", "--preview", LEASE)).toBe(1);
  expect(m.lines.pop()).toBe(busy);
  expect(existsSync(join(m.dir, "service.json"))).toBe(false);
  rmSync(lock);
  expect(await m.run("enable", "--preview", LEASE)).toBe(0);
  m.s.calls.length = 0;
  writeFileSync(lock, JSON.stringify({ pid: owner }), { mode: 0o600 });
  expect(await m.run("start")).toBe(1);
  expect(m.lines.pop()).toBe(busy);
  expect(m.s.calls.some(call => call.includes("start"))).toBe(false);
  // A holder that cannot be named is still a run; one that has exited is none.
  writeFileSync(lock, "{}", { mode: 0o600 });
  expect(await m.run("start")).toBe(1);
  expect(m.lines.pop()).toBe("A zeros connect for this folder is running. Stop it first.");
  writeFileSync(lock, JSON.stringify({ pid: 2 ** 22 + 1 }), { mode: 0o600 });
  expect(await m.run("start")).toBe(0);
  expect(m.lines.pop()).toBe("Mirror service started.");
});

it.skipIf(process.platform === "win32")("names one service for every spelling of the folder, also while the folder is missing", async () => {
  const m = setup();
  const link = join(m.base, "link");
  symlinkSync(m.parent, link);
  // A linked parent and a trailing separator name the folder the mirror recorded.
  expect(await manageMirrorService(["enable", "--cloud", m.workspaceId.toUpperCase(), "--preview", LEASE, "--folder", join(link, "web") + "/"], m.deps)).toBe(0);
  expect(JSON.parse(readFileSync(join(m.dir, "service.json"), "utf8"))).toMatchObject({ folder: m.folder });
  expect(await m.run("status")).toBe(MIRROR_NOT_CONNECTED);
  expect(m.lines.pop()).toBe("Mirror service: enabled, not running, not connected.");
  renameSync(m.folder, m.folder + ".away");
  expect(await manageMirrorService(["status", "--cloud", m.workspaceId, "--folder", join(link, "web")], m.deps)).toBe(MIRROR_NOT_CONNECTED);
  expect(m.lines.slice(-2)).toEqual(["Mirror service: enabled, not running, not connected.",
    `The mirror folder ${m.folder} is not available. If its disk is not mounted yet, the service waits for it.`]);
  // The update and the service's own definition select it by label.
  expect(await manageMirrorService(["status", "--label", m.label], m.deps)).toBe(MIRROR_NOT_CONNECTED);
});

it.skipIf(process.platform === "win32")("runs Node through a link to the same binary, so an upgrade that replaces the binary keeps it", async () => {
  const m = setup();
  // The versioned binary a package manager installs and the stable link it keeps pointing at the current one.
  const versioned = join(m.base, "Cellar", "node", "24.1.0", "node"), bin = join(m.base, "bin");
  mkdirSync(join(versioned, ".."), { recursive: true });
  mkdirSync(bin);
  writeFileSync(versioned, "");
  symlinkSync(versioned, join(bin, "node"));
  const deps = { ...m.deps, node: versioned, nodeLinks: { searchPath: bin, runtime: "", major: 24 } };
  const enable = (extra: Partial<MirrorServiceDeps> = {}) =>
    manageMirrorService(["enable", "--cloud", m.workspaceId, "--preview", LEASE, "--folder", m.folder], { ...deps, ...extra });
  // A link outside the temporary folder does not make a binary inside it last.
  expect(await enable({ tempRoots: [join(m.base, "Cellar")] })).toBe(1);
  expect(m.lines.pop()).toMatch(/^Install zeros outside a temporary folder/);
  // A link in a folder anyone can change is passed over.
  chmodSync(bin, 0o777);
  expect(await enable()).toBe(0);
  expect(JSON.parse(readFileSync(join(m.dir, "service.json"), "utf8"))).toMatchObject({ node: versioned });
  chmodSync(bin, 0o755);
  expect(await enable()).toBe(0);
  expect(JSON.parse(readFileSync(join(m.dir, "service.json"), "utf8"))).toMatchObject({ node: join(bin, "node"), nodeMajor: 24 });
  expect(String([...m.s.files.values()][0])).toContain(`ExecStart="${join(bin, "node")}" `);
  expect(await m.run("status")).toBe(MIRROR_NOT_CONNECTED);
  expect(m.lines.pop()).toBe("Mirror service: enabled, not running, not connected.");
  // The link now follows an upgrade to another major, which the package refuses before the supervisor runs.
  expect(await manageMirrorService(["status", "--cloud", m.workspaceId, "--folder", m.folder], { ...deps, nodeVersion: async () => "26.0.0" }))
    .toBe(MIRROR_NOT_CONNECTED);
  expect(m.lines.pop()).toBe(`The service runs ${join(bin, "node")}, which now starts Node 26.0.0; it needs Node 24. ` +
    "Install Node 24, then run zeros mirror service enable again.");
  // The status names a link whose binary is gone.
  rmSync(versioned);
  expect(await m.run("status")).toBe(MIRROR_NOT_CONNECTED);
  expect(m.lines.pop()).toBe(`The service runs ${join(bin, "node")}, which no longer exists. Run zeros mirror service enable again.`);
});

it.skipIf(process.platform === "win32")("never leaves a definition without its settings when an enable races a disable", async () => {
  const m = setup();
  expect(await m.run("enable", "--preview", LEASE)).toBe(0);
  // Disabling removes the login's last key; an enable of the same mirror starts while the definition is being removed.
  m.deps.removeKey = async (_home, name) => { m.removedKeys.push(name); m.setStored(false); return true; };
  const run = m.s.install.run!;
  let racing: Promise<number> | undefined;
  m.s.install.run = (file, args) => {
    if (!racing && args.includes("disable")) racing = m.run("enable", "--preview", LEASE);
    return run(file, args);
  };
  expect(await m.run("disable")).toBe(0);
  expect(racing).toBeDefined();
  // The enable waits for the disable, then finds no key and enables nothing.
  expect(await racing).toBe(1);
  expect(m.lines.pop()).toBe(`Store the CLI login key first: zeros login unlock-key store --preview ${LEASE}`);
  expect(existsSync(join(m.dir, "service.json"))).toBe(false);
  expect(m.s.files.size).toBe(0);
});

it.skipIf(process.platform === "win32")("supervises one mirror, reports it connected only from its live child, stops it in order and stays stopped after a permanent exit", async () => {
  const m = setup();
  expect(await m.run("enable", "--preview", LEASE)).toBe(0);
  const children: ReturnType<typeof fakeChild>[] = [], spawned: { argv: string[]; stdio: unknown }[] = [], log: string[] = [], waits: number[] = [];
  const supervise = () => runMirrorService(m.dir, {
    platform: "linux", pollMs: 20, drainMs: 1000, log: line => log.push(line),
    sleep: async ms => { waits.push(ms); },
    spawn: (file, args, options) => {
      spawned.push({ argv: [file, ...args], stdio: (options as { stdio: unknown }).stdio });
      const child = fakeChild();
      children.push(child);
      return child as unknown as ChildProcess;
    },
  });

  // A file left by the run before a power loss names another supervisor's child.
  writeFileSync(join(m.dir, MIRROR_READY_FILE), JSON.stringify({ token: "earlier", pid: process.pid, spawn: randomUUID() }), { mode: 0o600 });
  const first = supervise();
  await expect.poll(() => children.length).toBe(1);
  expect(existsSync(join(m.dir, MIRROR_READY_FILE))).toBe(false);
  expect(spawned[0]).toEqual({ argv: [process.execPath, "--no-global-search-paths", __filename, "connect", "--cloud", m.workspaceId,
    "--preview", LEASE, "--folder", m.folder, "--service", STOP_ON_STDIN_CLOSE, "--stored-unlock"], stdio: ["pipe", "pipe", "pipe"] });
  expect(runningSupervisor(m.dir, "zeros-mirror-service")).toMatchObject({ pid: process.pid });
  expect(await supervise()).toBe(SERVICE_EXIT.stopped);
  expect(log).toContain("stopped: another supervisor is already running this mirror");

  expect(await m.run("status")).toBe(MIRROR_NOT_CONNECTED);
  expect(m.lines.pop()).toBe(`Mirror service: enabled, running (supervisor process ${process.pid}), not connected.`);
  // Only the exact line counts.
  children[0]!.stdout.write(MIRROR_CONNECTED + " Press Ctrl+C to stop.\n");
  await expect.poll(() => log.includes("mirror: " + MIRROR_CONNECTED + " Press Ctrl+C to stop.")).toBe(true);
  expect(existsSync(join(m.dir, MIRROR_READY_FILE))).toBe(false);
  children[0]!.stdout.write(MIRROR_CONNECTED + "\n");
  await expect.poll(() => existsSync(join(m.dir, MIRROR_READY_FILE))).toBe(true);
  expect(await m.run("status")).toBe(0);
  expect(m.lines.pop()).toBe(`Mirror service: enabled, running (supervisor process ${process.pid}), connected.`);
  expect(log).toContain("mirror: Cloud mirror connected.");

  // The stop reaches the supervisor, which closes the child's stdin: it stops in order and stays registered, on every platform.
  expect(await m.run("stop")).toBe(0);
  expect(m.lines.pop()).toMatch(/^Mirror service stopped\. The mirror stays registered/);
  expect(await first).toBe(SERVICE_EXIT.stopped);
  expect(children[0]!.signals).toEqual([]);
  for (const file of [SERVICE_STOP_FILE, SERVICE_LOCK_FILE, MIRROR_READY_FILE]) expect(existsSync(join(m.dir, file))).toBe(false);

  // Ended, signed out, an unusable key or a folder that needs the person: recorded, and the next start stays stopped.
  for (const code of [SERVICE_EXIT.ended, SERVICE_EXIT.needsAttention, SERVICE_EXIT.needsSignIn, SERVICE_EXIT.unlockUnavailable]) {
    expect(await m.run("start")).toBe(0);
    const before = children.length;
    const run = supervise();
    await expect.poll(() => children.length).toBe(before + 1);
    children.at(-1)!.emit("exit", code, null);
    expect(await run).toBe(code);
    expect(JSON.parse(readFileSync(join(m.dir, SERVICE_MARKER_FILE), "utf8"))).toMatchObject({ code });
    expect(await supervise()).toBe(code);
    expect(children).toHaveLength(before + 1);
    if (code === SERVICE_EXIT.ended) {
      const disable = `zeros mirror service disable --cloud ${m.workspaceId} --folder ${m.folder}`;
      expect(log).toContain(`stop reason: This mirror was disconnected, replaced or lost access to the workspace; remove its service with ${disable}`);
      expect(await m.run("status")).toBe(MIRROR_NOT_CONNECTED);
      expect(m.lines.pop()).toMatch(new RegExp(`^Stopped at .*: This mirror was disconnected.*; remove its service with ${disable.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`));
    }
    if (code === SERVICE_EXIT.needsSignIn) {
      const signedOut = "This computer is signed out. Run zeros login --preview zd-1/0123456789ab, then zeros connect with a new folder.";
      expect(log).toContain("stop reason: " + signedOut);
      expect(await m.run("status")).toBe(MIRROR_NOT_CONNECTED);
      expect(m.lines.pop()).toMatch(new RegExp(`^Stopped at .*: ${signedOut.replaceAll(".", "\\.")}$`));
      // A sign-in that ran out leaves what the next one needs for this folder.
      for (const kept of ["kept", "sealed"]) {
        const file = join(m.home, ".zeros-cli-dev", `zd-1-0123456789ab.${kept}`);
        writeFileSync(file, "", { mode: 0o600 });
        expect(await m.run("status")).toBe(MIRROR_NOT_CONNECTED);
        expect(m.lines.pop()).toMatch(/: This computer's sign-in ran out\. Run zeros login --preview zd-1\/0123456789ab, then zeros mirror service start --cloud /);
        rmSync(file);
      }
    }
  }
  expect(await m.run("status")).toBe(MIRROR_NOT_CONNECTED);
  expect(m.lines.pop()).toMatch(/^Stopped at .*: The stored CLI login key cannot be used\. Run zeros login unlock-key store --preview zd-1\/0123456789ab, then zeros mirror service start --cloud /);

  // Retry later and failures restart it after a growing wait, without a marker.
  expect(await m.run("start")).toBe(0);
  waits.length = 0;
  const before = children.length;
  const retrying = supervise();
  for (const [i, code] of [SERVICE_EXIT.retryLater, SERVICE_EXIT.failed, SERVICE_EXIT.retryLater].entries()) {
    await expect.poll(() => children.length).toBe(before + i + 1);
    children.at(-1)!.emit("exit", code, null);
  }
  await expect.poll(() => children.length).toBe(before + 4);
  expect(waits).toEqual([30_000, 60_000, 120_000]);
  expect(existsSync(join(m.dir, SERVICE_MARKER_FILE))).toBe(false);
  children.at(-1)!.emit("exit", 0, null);
  expect(await retrying).toBe(SERVICE_EXIT.stopped);
});

it.skipIf(process.platform === "win32")("serves again for an update once connected, or once one child that says it is retrying has run 30 s, never in a crash loop", async () => {
  const m = setup();
  expect(await m.run("enable", "--preview", LEASE)).toBe(0);
  const children: ReturnType<typeof fakeChild>[] = [];
  const backoffs: (() => void)[] = [];
  /** Ends the supervisor's back-off once it has begun one. */
  const restart = async () => {
    await expect.poll(() => backoffs.length).toBe(1);
    backoffs.shift()!();
  };
  const supervise = () => runMirrorService(m.dir, {
    platform: "linux", pollMs: 20, drainMs: 1000, log: () => {},
    // A restart waits until the test lets it, as a back-off would.
    sleep: () => new Promise(resolve => { backoffs.push(() => resolve()); }),
    spawn: () => {
      const child = fakeChild();
      children.push(child);
      return child as unknown as ChildProcess;
    },
  });
  // A clock the check's own waits move, and a hook to act during the window.
  let clock = Date.now(), during: (() => void) | undefined;
  const check = async () => {
    const lines: string[] = [];
    const code = await manageMirrorService(["status", "--label", m.label, "--serving"], {
      ...m.deps, io: { out: line => lines.push(line), err: line => lines.push(line) }, now: () => clock,
      wait: async ms => { clock += ms; const act = during; during = undefined; act?.(); await new Promise(r => setTimeout(r, 30)); },
    });
    return { code, said: lines.join("\n") };
  };
  expect(await check()).toEqual({ code: MIRROR_NOT_CONNECTED, said: "The mirror service is not running." });
  // Not in the usage a person sees.
  expect(MIRROR_SERVICE_USAGE).not.toContain("--serving");

  const run = supervise();
  await expect.poll(() => children.length).toBe(1);
  /** What the supervisor recorded of the child's last status line. */
  const recorded = () => { try { return JSON.parse(readFileSync(join(m.dir, MIRROR_READY_FILE), "utf8")).state as string; } catch { return null; } };
  // A child that says nothing never serves, however long it runs: it may be stuck before it could say why.
  let begin = clock = Date.now();
  expect(await check()).toEqual({ code: MIRROR_NOT_CONNECTED, said: "The mirror has not connected, and has not said it is syncing, waiting or retrying." });
  expect(clock - begin).toBeGreaterThanOrEqual(MIRROR_SERVING_LIMIT_MS);
  // Syncing a long catch-up: it serves as running once the window has passed, never failed at the limit, and is not connected.
  children[0]!.stdout.write(MIRROR_SYNCING + "\n");
  await expect.poll(recorded).toBe("syncing");
  expect(await check()).toEqual({ code: 0, said: MIRROR_SERVING.running });
  begin = clock = Date.now();
  expect(await check()).toEqual({ code: 0, said: MIRROR_SERVING.running });
  expect(clock - begin).toBeGreaterThan(MIRROR_SERVING_MS - 5000);
  expect(clock - begin).toBeLessThan(MIRROR_SERVING_LIMIT_MS);
  expect(await m.run("status")).toBe(MIRROR_NOT_CONNECTED);
  // Waiting for its stopped workspace: it serves once the same child has run for the whole window.
  children[0]!.stdout.write(MIRROR_WAITING + "\n");
  await expect.poll(recorded).toBe("retrying");
  begin = clock = Date.now();
  expect(await check()).toEqual({ code: 0, said: MIRROR_SERVING.running });
  // It waited out the window, less the moment the child had already run.
  expect(clock - begin).toBeGreaterThan(MIRROR_SERVING_MS - 5000);

  // Any exit in the window fails it, even retry-later, and so does the next child until it has run the window itself.
  clock = Date.now();
  during = () => children[0]!.emit("exit", SERVICE_EXIT.retryLater, null);
  expect(await check()).toEqual({ code: MIRROR_NOT_CONNECTED, said: "The mirror restarted while it was checked." });
  expect(await check()).toEqual({ code: MIRROR_NOT_CONNECTED, said: "The mirror service is starting its mirror." });
  await restart();
  await expect.poll(() => children.length).toBe(2);
  clock = Date.now();
  during = () => children[1]!.emit("exit", SERVICE_EXIT.failed, null);
  expect(await check()).toEqual({ code: MIRROR_NOT_CONNECTED, said: "The mirror restarted while it was checked." });
  await restart();
  await expect.poll(() => children.length).toBe(3);

  // Connected: it serves at once, without waiting out the window.
  clock = Date.now();
  children[2]!.stdout.write(MIRROR_CONNECTED + "\n");
  await expect.poll(recorded).toBe("connected");
  const at = clock;
  expect(await check()).toEqual({ code: 0, said: MIRROR_SERVING.connected });
  expect(clock).toBe(at);
  expect(await m.run("status")).toBe(0);
  // Interrupted after it connected: no longer connected, and it serves as retrying; resumed: connected again.
  children[2]!.stdout.write(MIRROR_INTERRUPTED + "\n");
  await expect.poll(recorded).toBe("retrying");
  expect(await m.run("status")).toBe(MIRROR_NOT_CONNECTED);
  expect(m.lines.pop()).toMatch(/, not connected\.$/);
  clock = Date.now();
  expect(await check()).toEqual({ code: 0, said: MIRROR_SERVING.running });
  children[2]!.stdout.write(MIRROR_RESUMED + "\n");
  await expect.poll(recorded).toBe("connected");
  expect(await m.run("status")).toBe(0);
  // Connecting during the window ends it early as well.
  children[2]!.emit("exit", SERVICE_EXIT.retryLater, null);
  await restart();
  await expect.poll(() => children.length).toBe(4);
  begin = clock = Date.now();
  during = () => children[3]!.stdout.write(MIRROR_CONNECTED + "\n");
  expect(await check()).toEqual({ code: 0, said: MIRROR_SERVING.connected });
  expect(clock - begin).toBeLessThanOrEqual(1000);

  expect(await m.run("stop")).toBe(0);
  expect(await run).toBe(SERVICE_EXIT.stopped);
  expect(await check()).toEqual({ code: MIRROR_NOT_CONNECTED, said: "The mirror service is not running." });
});

/**
 * A stand-in for `connect --service --stop-on-stdin-close`: it reports
 * itself connected, and when its stdin ends it says so and exits 0, as the
 * real one does. It records its argv, pid and how it stopped beside itself.
 */
function pipeMirror(dir: string) {
  const script = join(dir, "mirror.cjs");
  writeFileSync(script, `const fs = require("node:fs"), path = require("node:path");
const at = name => path.join(__dirname, name);
fs.writeFileSync(at("argv"), JSON.stringify(process.argv.slice(2)));
fs.writeFileSync(at("pid"), String(process.pid));
console.log(${JSON.stringify(MIRROR_CONNECTED)});
process.on("SIGTERM", () => { fs.writeFileSync(at("stopped"), "SIGTERM"); process.exit(0); });
process.stdin.on("end", () => {
  console.log("Cloud mirror stopped. It stays connected for its next start.");
  fs.writeFileSync(at("stopped"), "stdin");
  process.exit(0);
});
process.stdin.resume();
`);
  return { script, read: (name: string) => existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : null };
}

const running = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

it.skipIf(process.platform === "win32")("stops a real mirror child by ending its stdin, never by a signal", async () => {
  const m = setup();
  const child = pipeMirror(m.base);
  expect(await manageMirrorService(["enable", "--cloud", m.workspaceId, "--preview", LEASE, "--folder", m.folder],
    { ...m.deps, launcher: child.script })).toBe(0);
  const log: string[] = [];
  const supervisor = runMirrorService(m.dir, { platform: "linux", pollMs: 20, log: line => log.push(line) });
  await expect.poll(() => existsSync(join(m.dir, MIRROR_READY_FILE)), { timeout: 10_000 }).toBe(true);
  expect(JSON.parse(child.read("argv")!)).toEqual(["connect", "--cloud", m.workspaceId, "--preview", LEASE, "--folder", m.folder,
    "--service", STOP_ON_STDIN_CLOSE, "--stored-unlock"]);
  expect(await m.run("status")).toBe(0);
  expect(await m.run("stop")).toBe(0);
  expect(await supervisor).toBe(SERVICE_EXIT.stopped);
  expect(child.read("stopped")).toBe("stdin");
  expect(log).toContain("mirror: Cloud mirror stopped. It stays connected for its next start.");
  expect(running(Number(child.read("pid")))).toBe(false);
});

it.skipIf(process.platform === "win32")("leaves no mirror running when its supervisor is killed outright: the pipe closes and the child exits", async () => {
  const m = setup();
  const child = pipeMirror(m.base);
  expect(await manageMirrorService(["enable", "--cloud", m.workspaceId, "--preview", LEASE, "--folder", m.folder],
    { ...m.deps, launcher: child.script })).toBe(0);
  const entry = resolve(__dirname, "../../../internal-host-entry.ts");
  const supervisor = spawn(process.execPath, ["--import", "tsx", entry, "mirror", "service", "run", "--label", m.label],
    { cwd: resolve(__dirname, "../../../../../.."), env: { ...process.env, HOME: m.home }, stdio: "ignore" });
  onTestFinished(() => { supervisor.kill("SIGKILL"); });
  await expect.poll(() => existsSync(join(m.dir, MIRROR_READY_FILE)), { timeout: 30_000, interval: 100 }).toBe(true);
  const pid = Number(child.read("pid"));
  expect(running(pid)).toBe(true);
  const gone = new Promise(done => supervisor.once("exit", done));
  supervisor.kill("SIGKILL");
  await gone;
  await expect.poll(() => child.read("stopped"), { timeout: 10_000 }).toBe("stdin");
  await expect.poll(() => running(pid), { timeout: 10_000 }).toBe(false);
  // The next supervisor clears what the killed one left before its child connects.
  expect(await m.run("status")).toBe(MIRROR_NOT_CONNECTED);
}, 60_000);

it.skipIf(process.platform === "win32")("waits for a missing mirror folder instead of starting a new mirror in its place", async () => {
  const m = setup();
  expect(await m.run("enable", "--preview", LEASE)).toBe(0);
  // As a disk not mounted yet at boot: the mount point is there, the mirror's folder is not.
  renameSync(m.folder, m.folder + ".away");
  const waits: number[] = [], children: ReturnType<typeof fakeChild>[] = [];
  const running = runMirrorService(m.dir, {
    platform: "linux", pollMs: 20, log: () => {},
    sleep: async ms => {
      waits.push(ms);
      if (waits.length === 2) renameSync(m.folder + ".away", m.folder);
    },
    spawn: () => {
      const child = fakeChild();
      children.push(child);
      return child as unknown as ChildProcess;
    },
  });
  await expect.poll(() => children.length).toBe(1);
  expect(waits.length).toBe(2);
  children[0]!.emit("exit", 0, null);
  expect(await running).toBe(SERVICE_EXIT.stopped);
});

it("keeps an unusual folder name out of every definition's command line", () => {
  const config = { version: 1 as const, id: randomUUID(), workspaceId: randomUUID(), lease: LEASE, node: "/usr/bin/node", launcher: "/opt/zeros/zeros.cjs" };
  const label = mirrorServiceLabel(config.workspaceId, "/media/a b%c$d");
  if (process.platform !== "win32") {
    const unit = systemdUnit(mirrorServiceSpec("/home/u/.zeros-cli-dev/services/" + label, label, { ...config, folder: "/media/a b%c$d" }));
    expect(unit).toContain('\nRequiresMountsFor="/media/a b%%c$d"\n');
    expect(unit).toContain(`\nWorkingDirectory=/home/u/.zeros-cli-dev/services/${label}\n`);
    expect(unit).toContain(`\nExecStart="/usr/bin/node" "--no-global-search-paths" "/opt/zeros/zeros.cjs" "mirror" "service" "run" "--label" "${label}"\n`);
  }
  const task = windowsTaskXml(mirrorServiceSpec(`C:\\Users\\u\\.zeros-cli-dev\\services\\${label}`, label,
    { ...config, node: "C:\\Program Files\\nodejs\\node.exe", launcher: "C:\\zeros\\zeros.cjs", folder: "C:\\Users\\u\\a b%c$d" }), "HOST\\u");
  expect(task).toContain(`<Arguments>--no-global-search-paths C:\\zeros\\zeros.cjs mirror service run --label ${label}</Arguments>`);
  expect(task).toContain(`<WorkingDirectory>C:\\Users\\u\\.zeros-cli-dev\\services\\${label}</WorkingDirectory>`);
  expect(task).not.toContain("a b%c$d");
});

it("hands over from the Windows logon task to a detached supervisor without a window", async () => {
  const spawned: { args: string[]; options: unknown }[] = [];
  const label = mirrorServiceLabel(randomUUID(), "C:\\Users\\u\\web");
  const code = await runMirrorService(mirrorServiceFolder("/home/u", label), {
    platform: "win32", log: () => {},
    spawn: (_file, args, options) => {
      spawned.push({ args, options });
      return { unref() {} } as unknown as ChildProcess;
    },
  });
  expect(code).toBe(SERVICE_EXIT.stopped);
  expect(spawned[0]!.args.slice(-6)).toEqual(["mirror", "service", "run", "--label", label, "--detached"]);
  expect(spawned[0]!.options).toMatchObject({ detached: true, stdio: "ignore", windowsHide: true });
});

it.skipIf(process.platform === "win32")("enables a mirror of several repositories from its project index, and names a connect of it that runs outside", async () => {
  const m = setup();
  const project = join(m.parent, "project");
  /** What a foreground `connect` of a workspace of several leaves: the index, one subfolder per repository, and the record. */
  const indexed = (accountId: string, patch: Record<string, unknown> = {}) => {
    mkdirSync(join(project, "api", ".zeros-sync"), { recursive: true, mode: 0o700 });
    writeFileSync(join(project, ".zeros-sync-project.json"), JSON.stringify({ version: 1, workspaceId: m.workspaceId, accountId,
      repositories: [{ position: 0, repositoryId: "42", folder: "api" }], ...patch }));
  };
  const accountId = JSON.parse(readFileSync(join(m.folder, ".zeros-sync", "root.json"), "utf8")).accountId as string;
  const key = createHash("sha256").update(JSON.stringify([accountId, m.workspaceId, project])).digest("hex");
  writeFileSync(join(m.home, ".zeros-cli-dev", `${LEASE.replace("/", "-")}.mirror-${key}.sealed`), "sealed", { mode: 0o600 });
  const enable = () => manageMirrorService(["enable", "--cloud", m.workspaceId, "--preview", LEASE, "--folder", project], m.deps);
  // An index naming another account is not this login's mirror, even with a record under this one's.
  indexed(randomUUID());
  expect(await enable()).toBe(1);
  expect(m.lines.pop()).toMatch(/is not a Cloud mirror of this workspace for this CLI login/);
  // Nor is one outside the index's exact shape.
  indexed(accountId, { extra: true });
  expect(await enable()).toBe(1);
  indexed(accountId, { workspaceId: randomUUID() });
  expect(await enable()).toBe(1);
  indexed(accountId);
  const lock = join(m.home, ".zeros-cli-dev", `${LEASE.replace("/", "-")}.mirror-${key}.lock`);
  writeFileSync(lock, JSON.stringify({ pid: process.ppid }), { mode: 0o600 });
  expect(await enable()).toBe(1);
  expect(m.lines.pop()).toBe(`A zeros connect for this folder is running in process ${process.ppid}. Stop it first.`);
  rmSync(lock);
  expect(await enable()).toBe(0);
  expect(m.lines).toContain("Mirror service enabled. It keeps this Cloud mirror running now and whenever you sign in.");
  m.lines.length = 0;
  expect(await manageMirrorService(["status", "--cloud", m.workspaceId, "--folder", project], m.deps)).toBe(MIRROR_NOT_CONNECTED);
  expect(m.lines.join("\n")).not.toMatch(/is not available/);
});

it.skipIf(process.platform === "win32")("refuses a folder holding both layouts, and a project index that is a link, hard-linked or large", async () => {
  const m = setup();
  const accountId = JSON.parse(readFileSync(join(m.folder, ".zeros-sync", "root.json"), "utf8")).accountId as string;
  const index = join(m.folder, ".zeros-sync-project.json"), text = JSON.stringify({ version: 1, workspaceId: m.workspaceId, accountId, repositories: [] });
  writeFileSync(index, text);
  expect(await m.run("enable", "--preview", LEASE)).toBe(1);
  expect(m.lines.pop()).toBe(`${m.folder} holds the metadata of both a one-repository mirror and a mirror of several repositories. ` +
    "Choose a new folder and connect it once.");
  rmSync(index);
  rmSync(join(m.folder, ".zeros-sync"), { recursive: true });
  const elsewhere = join(m.base, "index.json");
  writeFileSync(elsewhere, text);
  symlinkSync(elsewhere, index);
  expect(await m.run("enable", "--preview", LEASE)).toBe(1);
  expect(m.lines.pop()).toMatch(/is not a Cloud mirror of this workspace for this CLI login/);
  rmSync(index);
  linkSync(elsewhere, index);
  expect(await m.run("enable", "--preview", LEASE)).toBe(1);
  rmSync(index);
  writeFileSync(index, JSON.stringify({ version: 1, workspaceId: m.workspaceId, accountId,
    repositories: Array.from({ length: 1001 }, (_, i) => ({ position: 0, repositoryId: "42", folder: `f${i}` })) }));
  expect(await m.run("enable", "--preview", LEASE)).toBe(1);
  rmSync(index);
  writeFileSync(index, text);
  expect(await m.run("enable", "--preview", LEASE)).toBe(0);
});
