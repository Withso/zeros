// `zeros host service`: starts a host profile at logon or boot with the
// platform's service manager. Internal builds only. The supervisor
// (`host service run`) starts `host start --stored-unlock` as a child, which
// loads the stored unlock key itself; the supervisor never handles the key.
import { spawn, type ChildProcess } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";
import { acquireExclusiveLock, LockBusyError, ownerAlive, pidAlive, readRegularFile } from "../../../../../scripts/exclusive-file-lock.mjs";
import { callHostAdmin, HostNotRunningError } from "./admin-channel";
import { readHostIdentity } from "./host-db";
import { readPrivateFile, removePrivateFile, writePrivateFile } from "./private-file";
import { HostProfileBusyError } from "./profile-lock";
import { assertServiceSpec, hostServiceLabel, type ServiceSpec } from "./service-definition";
import { SERVICE_EXIT } from "./service-exit";
import {
  installService, lingering, serviceState, startService, uninstallService, type ServiceInstallDeps,
} from "./service-install";
import { serviceLog } from "./service-log";
import { clearServiceMarker, readServiceMarker, serviceStopReason, writeServiceMarker } from "./service-marker";
import { superviseService, type ServiceChild } from "./service-supervisor";
import { openHostProfile, type OpenHostProfile } from "./start";
import { checkedProfileRoot } from "./unlock-cli";
import { removeHostUnlock, storedHostUnlock, type HostUnlockStoreDeps } from "./unlock-store";

export const SERVICE_USAGE = "Expected host service enable --profile <folder> [--relay <origin>] [--terminal], " +
  "or host service disable|start|stop|status --profile <folder>.";
export const SERVICE_CONFIG_FILE = "service.json";
/** Held by the running supervisor, so a second logon or a manual run cannot start a second one. */
export const SERVICE_LOCK_FILE = "service.lock";
/** Asks the supervisor whose lock token it names to stop; Windows gives no other way to reach a detached one. */
export const SERVICE_STOP_FILE = "service-stop";
const SERVICE_LOCK_KIND = "zeros-host-service";

const Config = z.strictObject({
  version: z.literal(1),
  profileId: z.uuid(),
  relay: z.url({ protocol: /^https?$/ }).nullable(),
  terminal: z.boolean(),
  node: z.string().min(1).max(4096),
  launcher: z.string().min(1).max(4096),
});
type Config = z.infer<typeof Config>;

export interface ServiceCliDeps {
  io?: { out(line: string): void; err(line: string): void };
  install?: ServiceInstallDeps;
  store?: HostUnlockStoreDeps;
  /** The running program; recorded at enable so the service runs the same one. */
  node?: string;
  launcher?: string;
  tempRoots?: readonly string[];
  stopHost?: (root: string) => Promise<boolean>;
  wait?: (ms: number) => Promise<void>;
  /** Whether a process still runs; a stopped supervisor must have exited, not only released its lock. */
  alive?: (pid: number) => boolean;
  run?: RunDeps;
}

const description = "Zeros host";
const logDirectory = (root: string) => path.join(root, "logs");

function readConfig(root: string): Config | null {
  const text = readPrivateFile(root, SERVICE_CONFIG_FILE, 16_384);
  return text === null ? null : Config.parse(JSON.parse(text));
}

export function hostServiceSpec(root: string, config: Config): ServiceSpec {
  return {
    label: hostServiceLabel(config.profileId), description,
    program: config.node, args: ["--no-global-search-paths", config.launcher, "host", "service", "run", "--profile", root],
    workingDirectory: root, logDirectory: logDirectory(root),
    // A profile on a disk mounted after boot: without this, an empty mount point fails the profile's checks.
    mounts: [root],
  };
}

/** The child the supervisor runs: the host itself, unlocking with the stored key and never prompting. */
export function hostServiceChildArgs(root: string, config: Config): string[] {
  const start = config.relay ? ["host", "start", "--relay", config.relay, "--profile", root] : ["host", "start", "--profile", root];
  return ["--no-global-search-paths", config.launcher, ...start, ...(config.terminal ? ["--terminal"] : []), "--stored-unlock"];
}

function parse(args: readonly string[]) {
  const [verb, ...rest] = args;
  let root: string | undefined, relay: string | undefined, terminal = false, detached = false;
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i];
    if (flag === "--profile" && root === undefined && rest[i + 1]) root = rest[++i];
    else if (flag === "--relay" && verb === "enable" && relay === undefined && rest[i + 1]) relay = rest[++i];
    else if (flag === "--terminal" && verb === "enable" && !terminal) terminal = true;
    else if (flag === "--detached" && verb === "run" && !detached) detached = true;
    else return null;
  }
  if (!root || !path.isAbsolute(root)) return null;
  if (!["enable", "disable", "start", "stop", "status", "run"].includes(verb ?? "")) return null;
  return { verb: verb as "enable" | "disable" | "start" | "stop" | "status" | "run", root, relay, terminal, detached };
}

/** A path that a cleaned temporary folder or a replaced version could make disappear. */
function insideTemp(file: string, roots: readonly string[]) {
  return roots.some(root => file === root || file.startsWith(root + path.sep));
}

function exists(file: string) {
  try { return lstatSync(file).isFile(); } catch { return false; }
}

function openHeld(root: string): OpenHostProfile {
  return openHostProfile({ root }, { expectRoot: lstatSync(root, { bigint: true }) });
}

const defaultStopHost = async (root: string) => {
  try {
    const result = await callHostAdmin(root, { op: "stop" });
    return result.ok;
  } catch (error) {
    if (error instanceof HostNotRunningError) return false;
    throw error;
  }
};

type WrapperOwner = { pid: number; token: string };

/** The running supervisor of this profile's service, from its lock, or `null`. */
export function serviceSupervisor(root: string): WrapperOwner | null {
  let owner: Record<string, unknown> | null;
  try { owner = JSON.parse(readRegularFile(path.join(root, SERVICE_LOCK_FILE)) ?? "null"); } catch { return null; }
  if (!owner || owner.kind !== SERVICE_LOCK_KIND || owner.profileRoot !== root || typeof owner.token !== "string" ||
      !Number.isSafeInteger(owner.pid)) return null;
  return ownerAlive(owner) ? { pid: owner.pid as number, token: owner.token } : null;
}

/** Takes the supervisor lock, or `null` while another supervisor holds it. */
function holdSupervisor(root: string): { token: string; release(): void } | null {
  let release: () => void;
  try {
    release = acquireExclusiveLock({
      file: path.join(root, SERVICE_LOCK_FILE),
      record: { kind: SERVICE_LOCK_KIND, profileRoot: root },
      classify: ({ owner }) => {
        // Only a record of this profile's supervisor is retired when its run has ended.
        if (!owner || owner.kind !== SERVICE_LOCK_KIND || owner.profileRoot !== root) return "live";
        return ownerAlive(owner) ? "live" : "stale";
      },
    });
  } catch (error) {
    if (error instanceof LockBusyError) return null;
    throw error;
  }
  const owner = serviceSupervisor(root);
  if (!owner || owner.pid !== process.pid) {
    release();
    return null;
  }
  return { token: owner.token, release };
}

/** Asks the running supervisor to stop, and waits until it has; `false` when none runs. */
async function stopSupervisor(root: string, deps: ServiceCliDeps): Promise<boolean> {
  const running = serviceSupervisor(root);
  if (!running) return false;
  writePrivateFile(root, SERVICE_STOP_FILE, running.token, { exclusive: false });
  // The host drains first, as `zeros host stop` would; the supervisor then exits without restarting it.
  await (deps.stopHost ?? defaultStopHost)(root).catch(() => false);
  const wait = deps.wait ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  for (let waited = 0; waited < 60_000; waited += 500) {
    // Released, and exited: a service manager that still saw it running would take a start for a running service.
    if (serviceSupervisor(root)?.token !== running.token && (running.pid === process.pid || !(deps.alive ?? pidAlive)(running.pid))) return true;
    await wait(500);
  }
  throw new Error("The host service did not stop within a minute. Check host service status.");
}

export async function manageHostService(args: readonly string[], deps: ServiceCliDeps = {}): Promise<number> {
  const out = deps.io?.out ?? console.log, err = deps.io?.err ?? console.error;
  const command = parse(args);
  if (!command) {
    err(SERVICE_USAGE);
    return SERVICE_EXIT.usage;
  }
  const { verb, root } = command;
  if (verb === "run") return runHostService(root, { ...deps.run, detached: command.detached });
  try { checkedProfileRoot(root); } catch {
    let missing = false;
    try { lstatSync(root); } catch (error) { missing = (error as NodeJS.ErrnoException).code === "ENOENT"; }
    err(missing && verb === "status"
      ? `The profile folder ${root} is not available. If its disk is not mounted yet, the service waits for it.`
      : "Host service unavailable. Run host init first, and check the profile.");
    return 1;
  }
  try {
    if (verb === "enable") {
      const node = deps.node ?? process.execPath, launcher = deps.launcher ?? path.resolve(process.argv[1] ?? "");
      const temps = deps.tempRoots ?? [realpathSync.native(tmpdir())];
      if ((deps.install?.platform ?? process.platform) === "win32" && !command.relay) {
        err("On Windows a host service needs --relay <origin>: direct SSH hosting requires macOS or Linux.");
        return SERVICE_EXIT.usage;
      }
      if (!path.isAbsolute(launcher) || !exists(node) || !exists(launcher) || insideTemp(node, temps) || insideTemp(launcher, temps)) {
        err("Install zeros outside a temporary folder before enabling the service, so it still exists after a restart.");
        return 1;
      }
      let profile: OpenHostProfile;
      try { profile = openHeld(root); } catch (error) {
        err(error instanceof HostProfileBusyError ? "This host is running. Stop it first, then rerun this command." : "Host service unavailable. Check the profile.");
        return 1;
      }
      let config: Config;
      try {
        const identity = readHostIdentity(profile.hostDb);
        if (!identity) throw new Error();
        if (!storedHostUnlock(root, deps.store)) {
          err(`Store the unlock key first: zeros host unlock-key store --profile ${root}`);
          return 1;
        }
        config = Config.parse({ version: 1, profileId: identity.profileId, relay: command.relay ?? null, terminal: command.terminal, node, launcher });
        assertServiceSpec(hostServiceSpec(root, config));
        writePrivateFile(root, SERVICE_CONFIG_FILE, JSON.stringify(config), { exclusive: false });
        clearServiceMarker(root);
      } finally { profile.release(); }
      installService(hostServiceSpec(root, config), deps.install);
      out("Host service enabled. It starts this host now and whenever you sign in.");
      if ((deps.install?.platform ?? process.platform) === "win32")
        out("At each sign-in a console window opens for a moment while the service starts in the background.");
      if ((deps.install?.platform ?? process.platform) === "linux") {
        out(lingering(deps.install)
          ? "Lingering is on, so it also starts at boot before you sign in."
          : "It starts when you sign in. To start it at boot, run: sudo loginctl enable-linger <your user>");
      }
      return 0;
    }
    const config = readConfig(root);
    if (!config) {
      if (verb === "status") {
        out("No host service is enabled for this profile.");
        return 0;
      }
      err("No host service is enabled for this profile. Run host service enable first.");
      return 1;
    }
    const label = hostServiceLabel(config.profileId);
    if (verb === "start") {
      clearServiceMarker(root);
      if (serviceSupervisor(root)) {
        out("Host service is already running.");
        return 0;
      }
      startService(label, deps.install);
      out("Host service started.");
      return 0;
    }
    if (verb === "stop") {
      // The supervisor exits normally, so no manager restarts it; the next sign-in starts it again.
      out(await stopSupervisor(root, deps) ? "Host service stopped. It starts again when you next sign in, or with host service start."
        : "The host service is not running.");
      return 0;
    }
    if (verb === "status") {
      const state = serviceState(label, deps.install);
      const supervisor = serviceSupervisor(root);
      // Task Scheduler sees only the process it started, which hands over to a detached supervisor.
      out(`Host service: ${state.installed ? "enabled" : "not loaded"}, ` +
        `${supervisor ? `running (supervisor process ${supervisor.pid})` : "not running"}.`);
      const marker = readServiceMarker(root, config.profileId);
      if (marker) {
        const reason = serviceStopReason(marker.code, root);
        out(`Stopped at ${marker.at}: ${reason.meaning} To start it again: ${reason.clear}`);
      }
      for (const file of [config.node, config.launcher]) {
        if (!exists(file)) out(`The service runs ${file}, which no longer exists. Run zeros host service enable again.`);
      }
      return 0;
    }
    // disable: remove the definition, stop gracefully, then the key and settings.
    uninstallService(label, deps.install);
    await stopSupervisor(root, deps);
    let profile: OpenHostProfile | undefined;
    for (let attempt = 0; !profile; attempt++) {
      try { profile = openHeld(root); } catch (error) {
        if (!(error instanceof HostProfileBusyError) || attempt >= 60) throw error;
        await new Promise(resolve => setTimeout(resolve, 500));
      }
    }
    try {
      removeHostUnlock(profile, deps.store);
      removePrivateFile(root, SERVICE_CONFIG_FILE);
      clearServiceMarker(root);
    } finally { profile.release(); }
    out("Host service disabled. The stored unlock key was removed; starting this host needs the phrase again.");
    return 0;
  } catch (error) {
    err(error instanceof Error && error.message ? error.message : "Host service unavailable.");
    return 1;
  }
}

export interface RunDeps {
  /** Set on the supervisor Windows relaunches; the task's own process hands over to it. */
  detached?: boolean;
  platform?: NodeJS.Platform;
  spawn?: (file: string, args: string[], options: Parameters<typeof spawn>[2]) => ChildProcess;
  log?: (line: string) => void;
  /** How often the supervisor looks for a stop request. */
  pollMs?: number;
  /** How long a host may drain after a stop before it is ended. */
  drainMs?: number;
  stopHost?: (root: string) => Promise<boolean>;
  /** Waits between restarts; resolves early once `signal` aborts. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

/**
 * The supervisor the service manager runs. Never prompts. On Windows the
 * task's process starts a detached copy without a window and exits: a
 * logon task always has a console, and closing it would end the host.
 */
export async function runHostService(root: string, deps: RunDeps = {}): Promise<number> {
  const log = deps.log ?? serviceLog(logDirectory(root), "zeros-host");
  const launch = deps.spawn ?? spawn;
  const platform = deps.platform ?? process.platform;
  if (platform === "win32" && !deps.detached) {
    try {
      const child = launch(process.execPath, [...process.execArgv, process.argv[1] ?? "", "host", "service", "run", "--profile", root, "--detached"],
        { detached: true, stdio: "ignore", windowsHide: true });
      child.unref();
      return SERVICE_EXIT.stopped;
    } catch (error) {
      log("supervisor could not start: " + (error instanceof Error ? error.name : "error"));
      return SERVICE_EXIT.failed;
    }
  }
  let held: ReturnType<typeof holdSupervisor> = null;
  const stop = new AbortController();
  const signals = ["SIGTERM", "SIGINT", "SIGHUP"] as const;
  const abort = () => stop.abort();
  let poll: ReturnType<typeof setInterval> | undefined;
  try {
    const folderReady = () => {
      try { return lstatSync(root).isDirectory(); } catch { return false; }
    };
    for (const signal of signals) process.once(signal, abort);
    let config: Config | null = null;
    const load = () => {
      try { config = readConfig(root); } catch { config = null; }
      return config;
    };
    return await superviseService({
      folderReady,
      readMarker() {
        if (!load()) return folderReady() ? SERVICE_EXIT.usage : null;
        return readServiceMarker(root, config!.profileId)?.code ?? null;
      },
      writeMarker(code) { if (config) writeServiceMarker(root, config.profileId, code); },
      start(): ServiceChild {
        if (!held) {
          // Taken once the folder is there: the lock lives in the profile.
          held = holdSupervisor(root);
          if (!held) {
            log("stopped: another supervisor is already running this host");
            return { exit: Promise.resolve({ code: SERVICE_EXIT.stopped, signal: null }), stop() {} };
          }
          const token = held.token;
          // A request left for an earlier supervisor is not for this one.
          try { if (readPrivateFile(root, SERVICE_STOP_FILE, 256) !== token) removePrivateFile(root, SERVICE_STOP_FILE); } catch { /* checked again below */ }
          poll = setInterval(() => {
            try {
              if (readPrivateFile(root, SERVICE_STOP_FILE, 256) === token) {
                removePrivateFile(root, SERVICE_STOP_FILE);
                log("stop requested");
                stop.abort();
              }
            } catch { /* a damaged request is not one */ }
          }, deps.pollMs ?? 2000);
          poll.unref?.();
        }
        if (!config && !load()) return { exit: Promise.resolve({ code: SERVICE_EXIT.usage, signal: null }), stop() {} };
        const child = launch(config!.node, hostServiceChildArgs(root, config!), { cwd: root, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
        for (const stream of [child.stdout, child.stderr]) if (stream) createInterface({ input: stream }).on("line", line => log("host: " + line));
        log("started");
        const exit = new Promise<{ code: number | null; signal: string | null }>(resolve => {
          child.once("error", () => resolve({ code: SERVICE_EXIT.failed, signal: null }));
          child.once("exit", (code, signal) => resolve({ code, signal }));
        });
        return {
          exit,
          stop: () => {
            // Through the admin channel, so the host drains as `zeros host stop` does; Windows has no SIGTERM.
            void (deps.stopHost ?? defaultStopHost)(root).catch(() => false);
            const end = setTimeout(() => child.kill(), deps.drainMs ?? 30_000);
            void exit.then(() => clearTimeout(end));
          },
        };
      },
      log,
      sleep: deps.sleep ?? ((ms, signal) => new Promise(resolve => {
        const timer = setTimeout(resolve, ms);
        signal.addEventListener("abort", () => { clearTimeout(timer); resolve(undefined); }, { once: true });
      })),
      now: Date.now,
      stop: stop.signal,
      permanentExit: platform === "linux" ? "code" : "zero",
    });
  } catch (error) {
    log("supervisor failed: " + (error instanceof Error ? error.name : "error"));
    return SERVICE_EXIT.failed;
  } finally {
    if (poll) clearInterval(poll);
    for (const signal of signals) process.off(signal, abort);
    const owned = held as ReturnType<typeof holdSupervisor>;
    if (owned) {
      // A stop that ended the host before the poll saw its request leaves it behind.
      try { if (readPrivateFile(root, SERVICE_STOP_FILE, 256) === owned.token) removePrivateFile(root, SERVICE_STOP_FILE); } catch { /* the next supervisor ignores it */ }
      owned.release();
    }
  }
}
