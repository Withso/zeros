// The installed launcher's `update` with Zeros services running from it. A
// running host holds the installation's run lock, so the services are
// stopped first and started again afterwards, on the new version.
import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { readdirSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import { waitingFile } from "../../../../scripts/internal-release/exchange-files.mjs";
import { stageInstallationFile } from "../../src/engine/host/installation-exchange";
import { mirrorServiceFolder } from "../../src/engine/host/mirror-service-paths";
import { readPrivateFile, removePrivateFile, writePrivateFile } from "../../src/engine/host/private-file";
import { canonicalHostPath, hostProfileLayout } from "../../src/engine/host/profile";
import {
  inodeOf, installationIdentity, isMigrationCopy, loadPendingUpdate, MAX_UPDATE_RECORD, migrationCopy, PENDING_UPDATE, recordHash,
  UPDATE_ID, UPDATE_WAIT, UpdateRecordError, type PendingUpdate, type RestoreStep, type UpdateBuild,
} from "../../src/engine/host/update-record";
import { installedServices, serviceCommand, type ServiceInventoryDeps } from "../../src/engine/host/service-inventory";
import { syncDirectory } from "./controller-identity";
import { moveBack, planRestore } from "./database-restore";

/** A failed service-aware update, with what the operator should know. */
export class UpdateRefused extends Error {
  /** 1 by default; 8 when the services are left stopped for the operator. `busy`: only work that still runs was in the way. */
  constructor(message: string, readonly exit = 1, readonly busy = false) { super(message); }
}

/** The installation as an update publishes into it. */
export interface PublishedVersion {
  version: number;
  /** Records the version as rejected, then removes it; throws if it could not be removed. */
  reject(): void;
}

export interface ServiceUpdateDeps {
  /** Replacing the launcher leaves the serving version and its data unchanged. */
  installationFiles?: boolean;
  recoverOnly?: boolean;
  beforeStop?: () => void;
  /** Nobody asked for it, so a host also waits for a device that is being added. */
  byItself?: boolean;
  releases?: {
    current(previous?: UpdateBuild): UpdateBuild;
    candidate(): UpdateBuild;
    accept(version: number): void;
    reject(expected: UpdateBuild): void;
  };
  inventory?: ServiceInventoryDeps;
  /** Runs this installation's own launcher, as a separate command would. */
  cli?: (args: readonly string[]) => { status: number | null; output: string };
  /** How long a restarted service may take to serve again; a host's first start may migrate its profile. */
  healthMs?: number;
  pause?: (ms: number) => void;
  log?: (line: string) => void;
  /** Tests supply a virtual directory listing. A failed read throws. */
  readDir?: (dir: string) => string[];
  /**
   * Takes the installation's update lock for the whole run and returns its
   * release; throws UpdateRefused while another update holds it.
   */
  lock?: () => () => void;
  /** Tests supply a virtual one. */
  restoreDatabases?: (folder: string, copies: readonly string[]) => void;
}

/**
 * The kinds of service Zeros installs: the label prefix, the command whose
 * `service run|status|stop|start` manages one, the flags selecting it, and
 * the command that exits 0 once a restarted one serves, and the folder
 * where a database migration leaves its pre-migration copy.
 */
interface ServiceKind {
  prefix: string;
  scope: readonly string[];
  flags: readonly string[];
  noun: string;
  serves: (selector: readonly string[]) => string[];
  data: (selector: readonly string[]) => string;
  /** The check prints which signal passed, and the success line repeats it. */
  says?: true;
}
const KINDS: readonly ServiceKind[] = [
  { prefix: "build.zeros.host.", scope: ["host"], flags: ["--profile"], noun: "host service",
    serves: selector => ["host", "status", ...selector], data: selector => hostProfileLayout(selector[1]!).dataDir },
  // Serving: connected, or one child running for 30 s while its workspace is stopped or offline.
  { prefix: "build.zeros.mirror.", scope: ["mirror"], flags: ["--label"], noun: "Cloud mirror service",
    serves: selector => ["mirror", "service", "status", ...selector, "--serving"],
    data: selector => mirrorServiceFolder(homedir(), selector[1]!), says: true },
];

/** A host that made its whole start, by its own answer. */
const started = (output: string) => {
  try { const said = JSON.parse(output); return said.running === true && !said.updating; } catch { return false; }
};
const REPORT_LINES = 12;
const REPORT_CHARS = 2000;

type Pending = PendingUpdate;
interface Evidence { identity: string; copies: string[]; /** What the identity is made of. */ parts?: Record<string, string> }
const identityOf = (parts: Record<string, string>) => recordHash(JSON.stringify(Object.entries(parts).sort()));
/** The copies a version made since. Those `lost` with no newer one of the same database were not taken away by it. */
function migration(old: Evidence, now: Evidence) {
  const made = now.copies.filter(name => !old.copies.includes(name)), replaced = new Set(made.map(name => migrationCopy(name)!.database));
  return { made, lost: old.copies.filter(name => !now.copies.includes(name) && !replaced.has(migrationCopy(name)!.database)) };
}
/** A database's inode once its copy has been moved into its place. */
const moved = (steps: readonly RestoreStep[] = []) => Object.fromEntries(steps.map(({ database, inode }) => [database, inode]));
/** Held for the records of going back: a full disk can be why a version failed. */
const room = (id: string) => `.pending-update.${id}.tmp`;
const ROOM_BYTES = 48 * 1024;
const recoveryError = (older = false) => new UpdateRefused(
  (older ? "An older updater recorded device numbers. " : "") +
  "Cannot recover the interrupted update. Run zeros build-version and check service registrations, profile storage and migration copies. " +
  "Stop the affected services and preserve pending-update and pending-update-id outside the installation before manual recovery.", 8);

function loadPending(root: string) {
  try { return loadPendingUpdate(root); } catch (error) { throw recoveryError(error instanceof UpdateRecordError && error.older); }
}

export function clearPending(root: string) {
  // The room, and what an updater that was killed while it wrote a record left.
  for (const name of readdirSync(root)) if (/^\.pending-update(?:-id)?\.[0-9a-f-]{36}\.tmp$/.test(name)) removePrivateFile(root, name);
  removePrivateFile(root, PENDING_UPDATE);
  removePrivateFile(root, UPDATE_ID);
  if (process.platform !== "win32") syncDirectory(root);
}

export function checkPendingUninstall(root: string) {
  const pending = loadPending(root);
  if (!pending || !pending.services.every(service => service.manual))
    throw new UpdateRefused("Retry the interrupted update or explicitly stop each affected service before uninstalling.", 8);
}

function savePending(root: string, record: Pending) {
  const text = JSON.stringify({ record, checksum: recordHash(JSON.stringify(record)) });
  if (Buffer.byteLength(text) > MAX_UPDATE_RECORD) throw recoveryError();
  for (let tries = 1; ; tries++) {
    try {
      writePrivateFile(root, PENDING_UPDATE, text, { exclusive: false });
      if (process.platform !== "win32") syncDirectory(root);
      return;
    } catch {
      // Waiting hosts read the record, and Windows can refuse to replace a file that is being read.
      if (process.platform !== "win32" || tries === 5)
        throw new UpdateRefused("Cannot save update recovery information. Check available space and permissions, then retry the update.", 8);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
}

function serviceSettings(target: Target) {
  const config = JSON.parse(readPrivateFile(target.folder, "service.json", 16_384) ?? "null");
  return z.object({
    launcher: z.string(), node: z.string(), profileId: z.uuid().optional(), folder: z.string().optional(), workspaceId: z.uuid().optional(),
  }).passthrough().parse(config);
}

// Replacing zeros.cjs changes the installation identity used by ordinary
// updates. This record instead binds the directory and each service to its
// original registration. Both filenames must pass the oldest installer's checks.
const restartFile = waitingFile("restart");
const restarts = z.array(z.strictObject({ label: z.string(), identity: z.string(), manual: z.boolean() }));
type Restarts = z.infer<typeof restarts>;
const restartIdentity = (root: string, target: Target, evidence: Evidence) =>
  recordHash(JSON.stringify([root, inodeOf(root, true), target.label, target.node, target.folder, evidence.identity]));
function readRestarts(root: string): Restarts {
  return restarts.parse(JSON.parse(readPrivateFile(root, restartFile, MAX_UPDATE_RECORD) ?? "[]"));
}
function saveRestarts(root: string, entries: Restarts) {
  const bytes = Buffer.from(JSON.stringify(entries));
  if (bytes.length > MAX_UPDATE_RECORD) throw recoveryError();
  stageInstallationFile(root, "restart-write", bytes);
  renameSync(join(root, waitingFile("restart-write")), join(root, restartFile));
  if (process.platform !== "win32") syncDirectory(root);
}

// An explicit stop still means "stay stopped" when the updater already stopped the supervisor.
export function recordServiceStop(root: string, args: string[]) {
  const pending = loadPending(root);
  const entries = pending?.services ?? readRestarts(root);
  if (!entries.length) return;
  const flag = (name: string) => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
  const profile = flag("--profile"), folder = flag("--folder");
  for (const target of servicesOf(root, {})) {
    const item = entries.find(entry => entry.label === target.label);
    if (!item || (target.host ? "host" : "mirror") !== args[0]) continue;
    if (target.host) {
      if (!profile || canonicalHostPath(profile) !== target.folder) continue;
    } else if (flag("--label") !== target.label) {
      if (!folder) continue;
      const config = serviceSettings(target);
      const same = (path: string) => process.platform === "linux" ? path === config.folder : path.toLowerCase() === config.folder?.toLowerCase();
      if (config.workspaceId !== flag("--cloud")?.toLowerCase() || (!same(canonicalHostPath(folder)) && !same(resolve(folder)))) continue;
    }
    item.manual = true;
    if (!pending) {
      try { saveRestarts(root, entries); } catch (error) {
        removePrivateFile(root, restartFile);
        throw error;
      }
      continue;
    }
    try { savePending(root, pending); } catch (error) {
      // A later retry must not mistake a failed manual-stop write for permission to restart.
      removePrivateFile(root, UPDATE_ID);
      throw error;
    }
  }
}

interface Target {
  label: string;
  node: string;
  folder: string;
  /** For messages: the kind and what it serves. */
  name: string;
  command: (verb: string) => string[];
  serves: string[];
  host: boolean;
  data: string;
  says?: true;
}

/** The services that run from this installation's launcher, of every kind. */
function servicesOf(root: string, deps: ServiceUpdateDeps): Target[] {
  const launcher = join(root, "zeros.cjs");
  return KINDS.flatMap(kind => installedServices(kind.prefix, deps.inventory).flatMap(service => {
    const target = serviceCommand(service, kind.scope, kind.flags);
    if (!target || target.launcher !== launcher) return [];
    const { selector } = target;
    const data = kind.data(selector);
    const host = kind.scope[0] === "host";
    return [{
      label: service.label, folder: host ? selector[1]! : data, host, data, node: service.argv[0]!,
      name: `${kind.noun} for ${selector[1]}`,
      command: (verb: string) => [...kind.scope, "service", verb, ...(verb === "stop" && host ? ["--if-idle", ...(deps.byItself ? ["--by-itself"] : [])] : []), ...selector],
      serves: kind.serves(selector),
      ...(kind.says ? { says: kind.says } : {}),
    }];
  }));
}

// Hold the update lock through recovery and health checks. Only publication and rollback
// can also take the run lock, which belongs to the host while it serves.
export function serviceAwareUpdate(root: string, publishLocked: (expected?: UpdateBuild) => PublishedVersion, deps: ServiceUpdateDeps = {}) {
  const unlock = deps.lock?.();
  try { return updateWithServices(root, publishLocked, deps); } finally { unlock?.(); }
}

function updateWithServices(root: string, publishLocked: (expected?: UpdateBuild) => PublishedVersion, deps: ServiceUpdateDeps) {
  const log = deps.log ?? (line => console.log(line));
  const cli = deps.cli ?? (args => {
    // The worker may be running from the staging file that just became node.
    const node = deps.installationFiles ? join(root, process.platform === "win32" ? "node.exe" : "node") : process.execPath;
    const run = spawnSync(node, ["--no-global-search-paths", join(root, "zeros.cjs"), ...args],
      { encoding: "utf8", timeout: 180_000, windowsHide: true });
    return { status: run.error ? null : run.status, output: (run.stdout ?? "") + (run.stderr ?? "") };
  });
  const pause = deps.pause ?? (ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms));
  // Migration evidence is useful only on the same mounted profile. A missing
  // disk or inaccessible directory can never prove that no migration ran.
  const inspect = (target: Target): Evidence | null => {
    try {
      const parts: Record<string, string> = {};
      if (deps.releases) {
        const config = serviceSettings(target);
        if (config.launcher !== join(root, "zeros.cjs") || config.node !== target.node || canonicalHostPath(target.folder) !== target.folder ||
            (target.host ? target.label !== "build.zeros.host." + config.profileId : target.label !== target.command("start").at(-1))) return null;
        Object.assign(parts, { service: JSON.stringify([target.folder, inodeOf(target.folder, true), config]) });
      }
      if (!target.host) return { identity: identityOf(parts), copies: [], parts };
      if (!deps.readDir) Object.assign(parts, { data: inodeOf(target.data, true), "host.db": inodeOf(join(target.data, "host.db"), false),
        "zeros.db": inodeOf(join(target.data, "zeros.db"), false) });
      const names = deps.readDir ? deps.readDir(target.data) : readdirSync(target.data);
      if (!names.includes("host.db") || !names.includes("zeros.db")) return null;
      return { identity: identityOf(parts), copies: names.filter(isMigrationCopy), parts };
    } catch { return null; }
  };
  const run = (target: Target, verb: string) => cli(target.command(verb));
  /** A host that keeps failing can't say that it is idle. One that never served has nobody's work to wait for. */
  const end = (target: Target) => cli(target.command("stop").filter(arg => arg !== "--if-idle" && arg !== "--by-itself"));
  const stateOf = (target: Target) => {
    const status = run(target, "status");
    if (status.status !== 0 && (target.host || status.status !== 3)) return "unknown";
    if (/running \(supervisor process \d+\)/.test(status.output)) return "running";
    return /, not running[.,]/.test(status.output) ? "stopped" : "unknown";
  };
  /** What each failed step printed, so a refused update says why. */
  const report = (target: Target, step: string, output: string) => {
    const tail = output.trim().split(/\r?\n/).slice(-REPORT_LINES).join("\n  ").slice(-REPORT_CHARS);
    log(`The ${target.name} ${step}${tail ? ":\n  " + tail : "."}`);
  };
  /** What each serving check printed, for the success line of a kind that says which signal passed. */
  const signals = new Map<Target, string>();
  const serving = (target: Target, whole = false) => {
    for (const deadline = Date.now() + (deps.healthMs ?? 120_000); ;) {
      const check = cli(whole ? [...target.serves, "--json"] : target.serves);
      if (check.status === 0 && (!whole || started(check.output))) {
        const said = check.output.trim().split(/\r?\n/).at(-1)?.slice(0, 200);
        if (target.says && said) signals.set(target, said);
        return true;
      }
      if (Date.now() >= deadline) {
        report(target, `did not serve within ${Math.round((deps.healthMs ?? 120_000) / 1000)} s; ${target.serves.slice(0, 2).join(" ")} said`,
          check.output + "\n" + run(target, "status").output);
        return false;
      }
      pause(2000);
    }
  };
  const releases = deps.releases;
  const pending = releases && loadPending(root);
  const restoring = deps.installationFiles && deps.recoverOnly;
  const entries = deps.installationFiles ? readRestarts(root) : [];
  if (restoring && !entries.length) return 0;
  if (entries.length && !restoring) throw recoveryError();
  const inventory = servicesOf(root, deps);
  let installed: UpdateBuild | undefined;
  const before = new Map<Target, Evidence>();
  const stopped: Target[] = [];
  if (pending && releases) {
    try {
      installed = releases.current(pending.from);
      const after = installed.version === pending.to.version && installed.digest === pending.to.digest;
      const goingBack = pending.phase === "rollback" || pending.phase === "restoring";
      if (after ? pending.phase === "stopping" || pending.phase === "restoring" :
        installed.version !== pending.from.version || installed.digest !== pending.from.digest) throw recoveryError();
      // Never take a command or a path from the journal. Validate the entire set before any service starts.
      for (const item of pending.services) {
        if (item.manual) continue;
        const matches = inventory.filter(t => t.label === item.label);
        const target = matches[0];
        if (!target || matches.length !== 1) throw recoveryError();
        const evidence = inspect(target);
        if (!evidence || identityOf({ ...evidence.parts, ...moved(item.restore) }) !== item.identity || stateOf(target) === "unknown" ||
            migration(item, evidence).lost.length || (!after && !goingBack && migration(item, evidence).made.length))
          throw recoveryError();
        before.set(target, item);
        stopped.push(target);
      }
    } catch { throw recoveryError(); }
  }
  let journal = pending;
  const clear = () => {
    if (entries.length) removePrivateFile(root, restartFile);
    if (journal) {
      clearPending(root);
      journal = null;
    }
  };
  const canRestart = (target: Target) => {
    const old = before.get(target)!;
    const current = inspect(target);
    // Only the verified candidate can resume a migration it began before the interruption.
    const resume = (pending?.phase === "publishing" || pending?.phase === "starting") && installed?.version === pending.to.version;
    if (!current || current.identity !== old.identity) return false;
    const { made, lost } = migration(old, current);
    return !lost.length && (resume || !made.length);
  };
  const withheld = new Set<Target>();
  const start = (targets: readonly Target[]) => targets.filter(target => {
    if (pending) {
      const state = stateOf(target);
      if (state === "unknown") throw recoveryError();
      if (state === "running") return false;
    }
    if (!canRestart(target)) {
      withheld.add(target);
      report(target, "stays stopped because its profile changed before restart", "");
      return true;
    }
    const started = run(target, "start");
    if (started.status !== 0) report(target, `did not start (exit ${started.status ?? "none"})`, started.output);
    return started.status !== 0;
  });
  const restart = (targets: readonly Target[]) => {
    const failed = start(targets);
    for (const target of targets) if (!failed.includes(target) && !serving(target)) failed.push(target);
    // An earlier supervisor can exit during another service's health window.
    if (journal && !failed.length) return targets.filter(target => stateOf(target) !== "running");
    return failed;
  };
  const names = (targets: readonly Target[]) => targets.map(target => target.name).join(", ");
  const startCommands = (targets: readonly Target[]) => targets.map(target => "zeros " + target.command("start").join(" ")).join("; ");
  const restore = (targets: Target[], confirmed = true, reason = "Nothing was updated.") => {
    const down = journal ? restart(targets) : start(targets);
    if (down.length) throw new UpdateRefused(
      `${reason} Could not restore ${names(down)}. Check available space, profiles and service status, then run ${startCommands(down)}.`, 8);
    if (confirmed) clear();
  };
  // Before publication the old version is still selected. Only restore stops already confirmed.
  const checkpoint = (record: Pending) => {
    try {
      if (record.phase === "stopping" && record.services.length === 1) {
        writePrivateFile(root, room(record.id), randomBytes(ROOM_BYTES).toString("base64"), { exclusive: false });
        writePrivateFile(root, UPDATE_ID, record.id, { exclusive: false });
      }
      savePending(root, record);
    } catch {
      const reason = "Cannot save recovery information. Check available space and permissions. Nothing was updated.";
      restore(stopped, true, reason);
      throw new UpdateRefused(reason);
    }
  };
  /** From here on only going back is left. */
  const goBack = (phase: "rollback" | "restoring") => {
    if (!journal) return;
    removePrivateFile(root, room(journal.id));
    journal.phase = phase;
    savePending(root, journal);
  };
  /**
   * Once the failed version is gone: puts back what it migrated. `unverified`: storage that can't prove it is the
   * service's. `used`: a version that let devices in, whose data only the owner can give up.
   */
  const undo = () => {
    const unverified: Target[] = [], used: { target: Target; copies: string[] }[] = [], back: { target: Target; steps: RestoreStep[]; made: string[] }[] = [];
    for (const target of stopped) {
      const old = before.get(target)!, current = inspect(target), entry = journal?.services.find(item => item.label === target.label);
      const { made, lost } = current ? migration(old, current) : { made: [], lost: [] };
      if (!current || identityOf({ ...current.parts, ...moved(entry?.restore) }) !== old.identity || lost.length) unverified.push(target);
      else if (made.length && journal && readPrivateFile(target.folder, UPDATE_WAIT, 128) !== journal.id)
        used.push({ target, copies: made.map(name => join(target.data, name)) });
      else if (made.length || entry?.restore) {
        try {
          const steps = entry?.restore ?? (deps.restoreDatabases ? [] : planRestore(target.data, made));
          const next = { identity: identityOf({ ...current.parts, ...moved(steps) }), copies: old.copies.filter(name => current.copies.includes(name)) };
          before.set(target, next);
          if (entry) Object.assign(entry, next, { restore: steps });
          back.push({ target, steps, made });
        } catch (error) { throw unrestored(target, made, error); }
      }
    }
    if (back.length) {
      goBack("restoring");
      for (const { target, steps, made } of back) {
        try { (deps.restoreDatabases ?? ((folder, copies) => moveBack(folder, steps, copies)))(target.data, made); } catch (error) { throw unrestored(target, made, error); }
        log(`Restored the data of the ${target.name} from before the update.`);
      }
      for (const entry of journal?.services ?? []) delete entry.restore;
      goBack("rollback");
    }
    return { unverified, used };
  };
  const unrestored = (target: Target, made: readonly string[], error: unknown) => {
    report(target, "could not be given its data back", error instanceof Error ? error.message : "");
    return new UpdateRefused(`The ${target.name} stays stopped: its data from before the update could not be put back. ` +
      `It is in ${made.map(name => join(target.data, name)).join(", ")}. Check the folder's permissions, then run the update again.`, 8);
  };
  if (restoring) {
    for (const entry of entries) {
      if (entry.manual) continue;
      const matches = inventory.filter(target => target.label === entry.label);
      const target = matches[0];
      if (matches.length !== 1 || !target) throw recoveryError();
      const evidence = inspect(target);
      if (!evidence || restartIdentity(root, target, evidence) !== entry.identity) throw recoveryError();
      const state = stateOf(target);
      if (state === "unknown") throw recoveryError();
      if (state === "stopped") {
        before.set(target, evidence);
        stopped.push(target);
      }
    }
    restore(stopped);
    return 0;
  }
  let published: PublishedVersion;
  if (pending && releases && installed) {
    if (installed.version === pending.from.version) {
      const goingBack = pending.phase === "rollback" || pending.phase === "restoring";
      if (goingBack) {
        const { unverified, used } = undo();
        if (unverified.length || used.length) throw recoveryError();
      }
      restore(stopped);
      if (goingBack)
        throw new UpdateRefused(`Recovered the interrupted rollback. Services run version ${installed.version} again.`);
      if (deps.recoverOnly) return installed.version;
      return updateWithServices(root, publishLocked, deps);
    }
    published = { version: installed.version, reject: () => releases.reject(pending.to) };
  } else {
    const running = inventory.filter(target => {
      const state = stateOf(target);
      if (state === "unknown") throw new UpdateRefused(`Cannot verify service status for the ${target.name}. Nothing was updated.`);
      return state === "running";
    });
    for (const target of running) {
      const evidence = inspect(target);
      if (!evidence) throw new UpdateRefused(`The profile for the ${target.name} could not be verified. Nothing was stopped or updated.`);
      before.set(target, evidence);
    }
    if (releases && running.length) {
      const from = releases.current(), to = releases.candidate();
      if (to.version <= from.version) throw new UpdateRefused("The update must be newer than the installed version.");
      journal = { format: 2, id: randomUUID(), installation: installationIdentity(root), from, to, phase: "stopping", services: [] };
    }
    for (const target of running) {
      try {
        deps.beforeStop?.();
        if (deps.installationFiles) {
          entries.push({ label: target.label, identity: restartIdentity(root, target, before.get(target)!), manual: false });
          saveRestarts(root, entries);
        }
      } catch (error) {
        restore(stopped);
        throw error;
      }
      if (journal) {
        const { identity, copies } = before.get(target)!;
        journal.services.push({ label: target.label, identity, copies, manual: false });
        checkpoint(journal);
      }
      const stop = run(target, "stop");
      if (stop.status !== 0) {
        const state = stateOf(target);
        const down = state === "stopped";
        if (down) stopped.push(target);
        const uncertain = !down && (stop.status === null || state === "unknown");
        restore(stopped, !uncertain);
        if (uncertain)
          throw new UpdateRefused(`The stop of the ${target.name} is unconfirmed. Check its service status before restarting.`, 8);
        report(target, "did not stop", stop.output);
        throw new UpdateRefused(`The ${target.name} did not stop, so nothing was updated. Try again once no chat, terminal or sign-in runs there.`, 1, true);
      }
      stopped.push(target);
      log(`Stopped the ${target.name}.`);
    }
    if (journal) {
      journal.phase = "publishing";
      checkpoint(journal);
    }
    try { published = publishLocked(journal?.to); } catch (error) {
      if (error instanceof UpdateRefused && error.exit === 8) throw error;
      restore(stopped);
      throw error;
    }
  }
  const rollingBack = journal?.phase === "rollback";
  let failed = rollingBack ? stopped : restart(stopped);
  const hosts = stopped.filter(target => target.host);
  if (!rollingBack && !failed.length && journal && hosts.length) {
    // Each of them runs and can open its databases. Now each makes its whole start, and can still be undone until it works for somebody.
    const { id } = journal;
    journal.phase = "starting";
    savePending(root, journal);
    failed = hosts.filter(target => !serving(target, true));
    if (failed.length && hosts.some(target => readPrivateFile(target.folder, UPDATE_WAIT, 128) !== id)) {
      if (pending && releases) releases.accept(published.version);
      clear();
      throw new UpdateRefused(`Version ${published.version} stays: it works for somebody here already. The ${names(failed)} did not start on it. ` +
        `Check its log, then run ${startCommands(failed)}.`, 8);
    }
  }
  if (!rollingBack && !failed.length) {
    if (pending && releases) releases.accept(published.version);
    clear();
    for (const target of stopped) {
      const said = signals.get(target);
      log(`Started the ${target.name} on version ${published.version}${said ? ": " + said : ""}.`);
    }
    if (pending && releases && !deps.recoverOnly) {
      let requested;
      try { requested = releases.candidate(); } catch { /* report the recovered version below */ }
      if (requested?.digest !== pending.to.digest)
        throw new UpdateRefused(`Recovered version ${published.version}. Run update again for a different release.`);
    }
    return published.version;
  }
  if (deps.installationFiles)
    throw new UpdateRefused(`Installation files updated. Check service status, then run ${startCommands(failed)}.`, 8);
  if (!rollingBack) goBack("rollback");
  // Every restarted service stops before the version under it is removed.
  const stillRunning = stopped.filter(target => !withheld.has(target) && end(target).status !== 0);
  let removed = false;
  if (!stillRunning.length) {
    try { published.reject(); removed = true; } catch { /* reported below */ }
  }
  if (!removed) {
    if (stillRunning.length) throw new UpdateRefused(
      `Version ${published.version} did not serve. Rollback paused because ${names(stillRunning)} could not confirm a safe stop. Check service status before recovery.`, 8);
    if (journal) throw new UpdateRefused(`Version ${published.version} could not be removed. Check service status and retry the update to resume rollback.`, 8);
    throw new UpdateRefused(`Version ${published.version} did not serve for the ${names(failed)} and could not be removed` +
      `. The services stay stopped so they do not run it. Stop anything that runs from ${root}, run ` +
      `${join(root, "zeros.cjs")} update --roll-back, then start each again: ${startCommands(stopped)}.`,
    8);
  }
  // The previous version cannot open a profile the failed one migrated.
  const { unverified, used } = undo();
  const previous = stopped.filter(target => !unverified.includes(target) && !used.some(entry => entry.target === target));
  const down = restart(previous);
  for (const target of down) end(target);
  if (!down.length && !unverified.length && !used.length) clear();
  const removedText = `Version ${published.version} did not serve for the ${names(failed)}, so it was removed.`;
  if (unverified.length || used.length || down.length) {
    throw new UpdateRefused(removedText +
      unverified.map(target => ` The ${target.name} stays stopped because its profile and migration history could not be verified.` +
        " Check the storage and database versions before restarting.").join("") +
      used.map(({ target, copies }) => ` The ${target.name} stays stopped: version ${published.version} migrated its profile and may have let devices in, ` +
        `so its changes are kept. Its copy from before is ${copies.join(", ")}. Restore that copy while it is stopped, or update to a version that serves, ` +
        `then run zeros ${target.command("start").join(" ")}.`).join("") +
      (down.length ? ` The ${names(down)} did not serve on the previous version either, so it stays stopped. ` +
        `Check its log, then run ${startCommands(down)}.` : "") +
      (previous.length > down.length ? ` The others run the previous version again.` : "") +
      ` A later update skips version ${published.version} unless it is given --retry.`,
    8);
  }
  throw new UpdateRefused(removedText.slice(0, -1) + ` and the services run the previous version again. ` +
    `A later update skips version ${published.version} unless it is given --retry.`);
}
