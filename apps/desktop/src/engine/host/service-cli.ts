// `zeros host service`: starts a host profile at logon or boot with the
// platform's service manager. Internal builds only. The supervisor
// (`host service run`) starts `host start --stored-unlock` as a child, which
// loads the stored unlock key itself; the supervisor never handles the key.
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { callHostAdmin, HostNotRunningError } from "./admin-channel";
import { readHostIdentity } from "./host-db";
import { readPrivateFile, removePrivateFile, writePrivateFile } from "./private-file";
import { acquireHostProfileLock, HostProfileBusyError, type HostProfileOwnership } from "./profile-lock";
import { HostUpdatingError } from "./update-gate";
import { assertServiceSpec, hostServiceLabel, hostServiceSpec } from "./service-definition";
import { SERVICE_EXIT } from "./service-exit";
import { enterServiceGroup } from "./linux-groups";
import {
  dividesMemory, hostMemoryPolicy, installService, linuxWords, opensWindow, serviceState, startService, uninstallService, withoutSystemd, type ServiceInstallDeps,
} from "./service-install";
import { clearServiceMarker, readServiceMarker, serviceStopReason, SERVICE_CONFIG_FILE } from "./service-marker";
import {
  folderPresent, runningSupervisor, runSupervisor, SERVICE_LOCK_FILE, SERVICE_STOP_FILE, stopRunningSupervisor, waitForSupervisorExit,
  type SupervisorOwner, type SupervisorRunDeps,
} from "./service-runner";
import { runningNodeMajor, serviceNode, serviceNodeExists, serviceNodeMismatch, type ServiceNodeDeps } from "./service-node";
import type { ServiceInventoryDeps } from "./service-inventory";
import { installUpdater, removeUnusedUpdater, updaterSpec } from "./updater-service";
import { canonicalHostPath, hostProfileLayout } from "./profile";
import { openHostProfile, type OpenHostProfile } from "./start";
import { checkedProfileRoot } from "./unlock-cli";
import { removeHostUnlock, storedHostUnlock, type HostUnlockStoreDeps } from "./unlock-store";
import { wordsHere } from "../../cli-place";

export const SERVICE_USAGE = wordsHere("Expected host service enable --profile <folder> [--relay <origin>] [--terminal], " +
  "or host service disable|start|stop|status --profile <folder>.");
export { SERVICE_CONFIG_FILE, SERVICE_LOCK_FILE, SERVICE_STOP_FILE };
const SERVICE_LOCK_KIND = "zeros-host-service";

const Config = z.strictObject({
  version: z.literal(1),
  profileId: z.uuid(),
  relay: z.url({ protocol: /^https?$/ }).nullable(),
  terminal: z.boolean(),
  node: z.string().min(1).max(4096),
  /** The Node major the service was enabled with; absent in settings from before it was recorded. */
  nodeMajor: z.number().int().positive().optional(),
  launcher: z.string().min(1).max(4096),
});
type Config = z.infer<typeof Config>;
/** Ten seconds in all. */
const IDLE_TRIES = 20, IDLE_PAUSE_MS = 500;

export interface ServiceCliDeps {
  inventory?: ServiceInventoryDeps;
  io?: { out(line: string): void; err(line: string): void };
  install?: ServiceInstallDeps;
  store?: HostUnlockStoreDeps;
  /** The running program; recorded at enable so the service runs the same one. */
  node?: string;
  /** How the recorded Node is chosen; see serviceNode. */
  nodeLinks?: ServiceNodeDeps;
  /** The Node version a recorded program now starts; see serviceNodeVersion. */
  nodeVersion?: (file: string) => Promise<string | null>;
  launcher?: string;
  tempRoots?: readonly string[];
  stopHost?: (root: string) => Promise<boolean>;
  wait?: (ms: number) => Promise<void>;
  admin?: typeof callHostAdmin;
  /** Whether a process still runs; a stopped supervisor must have exited, not only released its lock. */
  alive?: (pid: number) => boolean;
  run?: RunDeps;
}

function readConfig(root: string): Config | null {
  const text = readPrivateFile(root, SERVICE_CONFIG_FILE, 16_384);
  return text === null ? null : Config.parse(JSON.parse(text));
}

/** The child the supervisor runs: the host itself, unlocking with the stored key and never prompting. */
export function hostServiceChildArgs(root: string, config: Config): string[] {
  const start = config.relay ? ["host", "start", "--relay", config.relay, "--profile", root] : ["host", "start", "--profile", root];
  return ["--no-global-search-paths", config.launcher, ...start, ...(config.terminal ? ["--terminal"] : []), "--stored-unlock"];
}

function parse(args: readonly string[]) {
  const [verb, ...rest] = args;
  let root: string | undefined, relay: string | undefined, terminal = false, detached = false, ifIdle = false, byItself = false, keepKey = false;
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i];
    if (flag === "--profile" && root === undefined && rest[i + 1]) root = rest[++i];
    else if (flag === "--relay" && verb === "enable" && relay === undefined && rest[i + 1]) relay = rest[++i];
    else if (flag === "--terminal" && verb === "enable" && !terminal) terminal = true;
    // An uninstall: whoever installs again goes on with the same computer.
    else if (flag === "--keep-key" && verb === "disable" && !keepKey) keepKey = true;
    else if (flag === "--if-idle" && verb === "stop" && !ifIdle) ifIdle = true;
    else if (flag === "--by-itself" && ifIdle && !byItself) byItself = true;
    else if (flag === "--detached" && verb === "run" && !detached) detached = true;
    else return null;
  }
  if (!root || !path.isAbsolute(root)) return null;
  if (!["enable", "disable", "start", "stop", "status", "run"].includes(verb ?? "")) return null;
  return { verb: verb as "enable" | "disable" | "start" | "stop" | "status" | "run", root, relay, terminal, detached, ifIdle, byItself, keepKey };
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

/** The installation a launcher belongs to, when `zeros update` manages it. */
function managedInstallation(launcher: string): string | null {
  const root = path.dirname(launcher);
  try { return path.basename(launcher) === "zeros.cjs" && readdirSync(root).some(name => /^build-[1-9]\d*$/.test(name)) ? root : null; } catch { return null; }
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

/** The running supervisor of this profile's service, from its lock, or `null`. */
export function serviceSupervisor(root: string): SupervisorOwner | null {
  return runningSupervisor(root, SERVICE_LOCK_KIND);
}

/** Asks the running supervisor to stop, and waits until it has; `false` when none runs. */
function stopSupervisor(root: string, deps: ServiceCliDeps): Promise<boolean> {
  // The host drains first, as `zeros host stop` would; the supervisor then exits without restarting it.
  return stopRunningSupervisor(root, SERVICE_LOCK_KIND, {
    drain: () => (deps.stopHost ?? defaultStopHost)(root), wait: deps.wait, alive: deps.alive, what: "host service",
  });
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
      const temps = deps.tempRoots ?? [realpathSync.native(tmpdir())];
      const node = serviceNode(deps.node ?? process.execPath, temps, deps.nodeLinks);
      const launcher = deps.launcher ?? path.resolve(process.argv[1] ?? "");
      if ((deps.install?.platform ?? process.platform) === "win32" && !command.relay) {
        err("On Windows a host service needs --relay <origin>: direct SSH hosting requires macOS or Linux.");
        return SERVICE_EXIT.usage;
      }
      if (!path.isAbsolute(launcher) || !serviceNodeExists(node) || !exists(launcher) || insideTemp(node, temps) || insideTemp(launcher, temps)) {
        err("Install zeros outside a temporary folder before enabling the service, so it still exists after a restart.");
        return 1;
      }
      let profile: OpenHostProfile;
      try { profile = openHeld(root); } catch (error) {
        err(error instanceof HostUpdatingError ? error.message : error instanceof HostProfileBusyError ? "This host is running. Stop it first, then rerun this command." : "Host service unavailable. Check the profile.");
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
        config = Config.parse({ version: 1, profileId: identity.profileId, relay: command.relay ?? null, terminal: command.terminal, node,
          nodeMajor: deps.nodeLinks?.major ?? runningNodeMajor(), launcher });
        assertServiceSpec(hostServiceSpec(root, config));
        writePrivateFile(root, SERVICE_CONFIG_FILE, JSON.stringify(config), { exclusive: false });
        clearServiceMarker(root);
      } finally { profile.release(); }
      installService(hostServiceSpec(root, config), deps.install);
      const alone = withoutSystemd(deps.install);
      out(alone ? "Host service enabled. It runs now." : "Host service enabled. It starts this host now and whenever you sign in.");
      const installation = managedInstallation(launcher);
      if (installation && !alone) {
        try {
          installUpdater(updaterSpec(installation, node, path.join(root, "logs")), deps.install);
          out("The updater is set up too. It runs when you sign in and once at night, and ends by itself.");
        } catch { err("Automatic updates could not be set up. The host works without them. Run host service enable again to retry."); }
      }
      if (opensWindow(hostServiceSpec(root, config), deps.install))
        out("At each sign-in a console window opens for a moment while the service starts in the background.");
      if ((deps.install?.platform ?? process.platform) === "linux") {
        out(linuxWords(deps.install));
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
      if (command.ifIdle) {
        const owner = serviceSupervisor(root);
        // A failed startup can leave neither an admin channel nor a
        // supervisor. Only a missing lock and an absent host prove this.
        const admin = deps.admin ?? callHostAdmin, wait = deps.wait ?? (ms => new Promise<void>(resolve => { setTimeout(resolve, ms); }));
        const status = await admin(root, { op: "status" }).catch(error => {
          if (error instanceof HostNotRunningError) return null;
          throw error;
        });
        if (!owner && !status && !lstatSync(path.join(root, SERVICE_LOCK_FILE), { throwIfNoEntry: false })) {
          out("The host service is not running.");
          return 0;
        }
        if (owner && status?.ok && "status" in status && owner.token === serviceSupervisor(root)?.token) {
          // By itself it also has the host look through everything that runs there.
          const ask = () => admin(root, { op: "stop-if-idle", bootId: status.status.bootId, ...(command.byItself && { byItself: true }) }, command.byItself ? 30_000 : undefined);
          let stopped = await ask();
          // What an app asks in that very moment counts as work too. An update that nobody pressed for comes back later by itself.
          for (let tries = command.byItself ? 0 : IDLE_TRIES; tries > 0 && !stopped.ok; tries--) {
            await wait(IDLE_PAUSE_MS);
            stopped = await ask();
          }
          if (stopped.ok && "stopping" in stopped) {
            await waitForSupervisorExit(root, SERVICE_LOCK_KIND, owner, { what: "host service", wait: deps.wait, alive: deps.alive });
            if (!serviceSupervisor(root)) {
              out("Host service stopped for update.");
              return 0;
            }
          }
        }
        err("Update deferred. The host is busy or could not confirm it is idle.");
        return 1;
      }
      // The supervisor exits normally, so no manager restarts it; the next sign-in starts it again.
      out(await stopSupervisor(root, deps) ? `Host service stopped. It starts again ${withoutSystemd(deps.install) ? "" : "when you next sign in, or "}with host service start.`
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
      for (const [file, present] of [[config.node, serviceNodeExists], [config.launcher, exists]] as const) {
        if (!present(file)) out(`The service runs ${file}, which no longer exists. Run zeros host service enable again.`);
      }
      const mismatch = await serviceNodeMismatch(config.node, config.nodeMajor, "zeros host service enable", deps.nodeVersion);
      if (mismatch) out(mismatch);
      return 0;
    }
    // disable: remove the definition, stop gracefully, then the key and settings.
    uninstallService(label, deps.install);
    await stopSupervisor(root, deps);
    // Only the lock: its owner can disable it during an update too, when no command opens the databases.
    const layout = hostProfileLayout(canonicalHostPath(root));
    let held: HostProfileOwnership | undefined;
    for (let attempt = 0; !held; attempt++) {
      try { held = acquireHostProfileLock(layout); } catch (error) {
        if (!(error instanceof HostProfileBusyError) || attempt >= 60) throw error;
        await new Promise(resolve => setTimeout(resolve, 500));
      }
    }
    try {
      if (!command.keepKey) removeHostUnlock({ layout }, deps.store);
      removePrivateFile(root, SERVICE_CONFIG_FILE);
      clearServiceMarker(root);
    } finally { held.release(); }
    const installation = managedInstallation(config.launcher);
    if (installation) removeUnusedUpdater(installation, deps.install, deps.inventory);
    out(command.keepKey ? "Host service disabled." : "Host service disabled. The stored unlock key was removed; starting this host needs the phrase again.");
    return 0;
  } catch (error) {
    err(error instanceof Error && error.message ? error.message : "Host service unavailable.");
    return 1;
  }
}

export interface RunDeps extends SupervisorRunDeps {
  stopHost?: (root: string) => Promise<boolean>;
}

/** The supervisor the service manager runs for a host profile. */
export function runHostService(root: string, deps: RunDeps = {}): Promise<number> {
  let checkedPolicy = false, leave: (() => void) | null = null;
  return runSupervisor({
    dir: root, kind: SERVICE_LOCK_KIND, prefix: "host: ", tag: "zeros-host", what: "host",
    relaunch: ["host", "service", "run", "--profile", root],
    folderReady: () => folderPresent(root),
    load() {
      const config = readConfig(root);
      // The manager can start the service at boot without a CLI start.
      if (config && !checkedPolicy) {
        checkedPolicy = true;
        const label = hostServiceLabel(config.profileId);
        hostMemoryPolicy(label, "start");
        leave = enterServiceGroup(label, () => dividesMemory(label));
      }
      return config && { id: config.profileId, node: config.node, args: hostServiceChildArgs(root, config), cwd: root };
    },
    // Through the admin channel, so the host drains as `zeros host stop` does; Windows has no SIGTERM.
    drain: () => { void (deps.stopHost ?? defaultStopHost)(root).catch(() => false); },
  }, deps).finally(() => leave?.());
}
