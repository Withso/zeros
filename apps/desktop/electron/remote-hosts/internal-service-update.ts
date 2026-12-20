// The installed launcher's `update` with Zeros services running from it. A
// running host holds the installation's run lock, so the services are
// stopped first and started again afterwards, on the new version.
import { spawnSync } from "node:child_process";
import { lstatSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { mirrorServiceFolder } from "../../src/engine/host/mirror-service-paths";
import { hostProfileLayout } from "../../src/engine/host/profile";
import { installedServices, serviceCommand, type ServiceInventoryDeps } from "../../src/engine/host/service-inventory";

/** A failed service-aware update, with what the operator should know. */
export class UpdateRefused extends Error {
  /** 1 by default; 8 when the services are left stopped for the operator. */
  constructor(message: string, readonly exit = 1) { super(message); }
}

/** The installation as an update publishes into it. */
export interface PublishedVersion {
  version: number;
  /** Records the version as rejected, then removes it; throws if it could not be removed. */
  reject(): void;
}

export interface ServiceUpdateDeps {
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

const REPORT_LINES = 12;
const REPORT_CHARS = 2000;

/** The copy prepareMigrationBackup (engine/db/migration-backup.ts) writes before it migrates `<name>.db`. */
const MIGRATION_BACKUP = /^[A-Za-z0-9_-]+\.db\.pre-migration-v\d+-[0-9A-Za-z]+\.bak$/;

interface Target {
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
    return [{ name: `${kind.noun} for ${selector.filter((_, i) => i % 2).join(" ")}`,
      command: (verb: string) => [...kind.scope, "service", verb, ...(verb === "stop" && kind.scope[0] === "host" ? ["--if-idle"] : []), ...selector], serves: kind.serves(selector), host: kind.scope[0] === "host", data: kind.data(selector),
      ...(kind.says ? { says: kind.says } : {}) }];
  }));
}
/**
 * Updates with the services that run from this installation stopped:
 * a running host holds the installation's run lock, and a stopped service's
 * supervisor exits normally, which no service manager restarts. Only
 * services that were running are started again, on the new version. If one
 * does not serve again (for a host, its admin channel answering; Relay
 * need not be reachable), they are stopped, the version this update
 * published is recorded as rejected and removed, and they start again on
 * the previous one, which must serve too. If it cannot be removed they stay
 * stopped: the launcher runs the newest version, so starting them would run
 * the failed one. Migrations only go forward, so a service whose profile the
 * new version began migrating (it left a pre-migration copy) stays stopped
 * too, named with that copy.
 * The update lock is held throughout, so two updates never interleave.
 */
export function serviceAwareUpdate(root: string, publishLocked: () => PublishedVersion, deps: ServiceUpdateDeps = {}) {
  const release = deps.lock?.();
  try { return updateWithServices(root, publishLocked, deps); } finally { release?.(); }
}

function updateWithServices(root: string, publishLocked: () => PublishedVersion, deps: ServiceUpdateDeps) {
  const log = deps.log ?? (line => console.log(line));
  const cli = deps.cli ?? (args => {
    const run = spawnSync(process.execPath, ["--no-global-search-paths", join(root, "zeros.cjs"), ...args],
      { encoding: "utf8", timeout: 180_000, windowsHide: true });
    return { status: run.error ? null : run.status, output: (run.stdout ?? "") + (run.stderr ?? "") };
  });
  const pause = deps.pause ?? (ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms));
  // Migration evidence is useful only on the same mounted profile. A missing
  // disk or inaccessible directory can never prove that no migration ran.
  const inspect = (target: Target) => {
    if (!target.host) return { identity: "", copies: [] as string[] };
    try {
      const identity = deps.readDir ? target.data : [target.data, join(target.data, "host.db"), join(target.data, "zeros.db")]
        .map((file, index) => {
          const info = lstatSync(file, { bigint: true });
          if (!(index === 0 ? info.isDirectory() : info.isFile())) throw new Error();
          return `${info.dev}:${info.ino}`;
        }).join("/");
      const names = deps.readDir ? deps.readDir(target.data) : readdirSync(target.data);
      if (!names.includes("host.db") || !names.includes("zeros.db")) return null;
      return { identity, copies: names.filter(name => MIGRATION_BACKUP.test(name)) };
    } catch { return null; }
  };
  const run = (target: Target, verb: string) => cli(target.command(verb));
  const stateOf = (target: Target) => {
    const status = run(target, "status");
    if (status.status !== 0 && (target.host || status.status !== 3)) return "unknown";
    if (/running \(supervisor process \d+\)/.test(status.output)) return "running";
    return /, not running[.,]/.test(status.output) ? "stopped" : "unknown";
  };
  const running = servicesOf(root, deps).filter(target => {
    const state = stateOf(target);
    if (state === "unknown") throw new UpdateRefused(`Cannot verify service status for the ${target.name}. Nothing was updated.`);
    return state === "running";
  });
  /** What each failed step printed, so a refused update says why. */
  const report = (target: Target, step: string, output: string) => {
    const tail = output.trim().split(/\r?\n/).slice(-REPORT_LINES).join("\n  ").slice(-REPORT_CHARS);
    log(`The ${target.name} ${step}${tail ? ":\n  " + tail : "."}`);
  };
  const before = new Map(running.map(target => {
    const evidence = inspect(target);
    if (!evidence) throw new UpdateRefused(`The profile for the ${target.name} could not be verified. Nothing was stopped or updated.`);
    return [target, evidence] as const;
  }));
  const unchanged = (target: Target) => {
    const old = before.get(target)!;
    const current = inspect(target);
    return current && current.identity === old.identity && current.copies.length === old.copies.length &&
      current.copies.every(name => old.copies.includes(name));
  };
  const withheld = new Set<Target>();
  const start = (targets: readonly Target[]) => targets.filter(target => {
    if (!unchanged(target)) {
      withheld.add(target);
      report(target, "stays stopped because its profile changed before restart", "");
      return true;
    }
    const started = run(target, "start");
    if (started.status !== 0) report(target, `did not start (exit ${started.status ?? "none"})`, started.output);
    return started.status !== 0;
  });
  const names = (targets: readonly Target[]) => targets.map(target => target.name).join(", ");
  const startCommands = (targets: readonly Target[]) => targets.map(target => "zeros " + target.command("start").join(" ")).join("; ");
  const restore = (targets: Target[]) => {
    const down = start(targets);
    if (down.length) throw new UpdateRefused(`Nothing was updated. Check the profiles and service status of ${names(down)} before restarting.`, 8);
  };
  const stopped: Target[] = [];
  for (const target of running) {
    const stop = run(target, "stop");
    if (stop.status !== 0) {
      const state = stateOf(target);
      const down = state === "stopped";
      if (down) stopped.push(target);
      restore(stopped);
      if (!down && (stop.status === null || state === "unknown"))
        throw new UpdateRefused(`The stop of the ${target.name} is unconfirmed. Check its service status before restarting.`, 8);
      throw new UpdateRefused(`The ${target.name} did not stop, so nothing was updated. Check its service status.`);
    }
    stopped.push(target);
    log(`Stopped the ${target.name}.`);
  }
  let published;
  try { published = publishLocked(); } catch (error) {
    if (error instanceof UpdateRefused && error.exit === 8) throw error;
    restore(stopped);
    throw error;
  }
  /** What each serving check printed, for the success line of a kind that says which signal passed. */
  const signals = new Map<Target, string>();
  const serving = (target: Target) => {
    for (const deadline = Date.now() + (deps.healthMs ?? 120_000); ;) {
      const check = cli(target.serves);
      if (check.status === 0) {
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
  /** Started, and serving within the health window. */
  const restart = (targets: readonly Target[]) => {
    const notStarted = start(targets);
    return [...notStarted, ...targets.filter(target => !notStarted.includes(target) && !serving(target))];
  };
  const failed = restart(stopped);
  if (!failed.length) {
    for (const target of stopped) {
      const said = signals.get(target);
      log(`Started the ${target.name} on version ${published.version}${said ? ": " + said : ""}.`);
    }
    return published.version;
  }
  // Every restarted service stops before the version under it is removed.
  const stillRunning = stopped.filter(target => !withheld.has(target) && run(target, "stop").status !== 0);
  let removed = false;
  if (!stillRunning.length) {
    try { published.reject(); removed = true; } catch { /* reported below */ }
  }
  if (!removed) {
    if (stillRunning.length) throw new UpdateRefused(
      `Version ${published.version} did not serve. Rollback paused because ${names(stillRunning)} could not confirm a safe stop. Check service status before recovery.`, 8);
    throw new UpdateRefused(`Version ${published.version} did not serve for the ${names(failed)} and could not be removed` +
      `. The services stay stopped so they do not run it. Stop anything that runs from ${root}, run ` +
      `${join(root, "zeros.cjs")} update --roll-back, then start each again: ${startCommands(stopped)}.`,
    8);
  }
  // The previous version cannot open a profile the failed one migrated.
  const unverified: Target[] = [];
  const migrated = stopped.flatMap(target => {
    const old = before.get(target)!;
    const current = inspect(target);
    if (!current || old.identity !== current.identity) {
      unverified.push(target);
      return [];
    }
    const made = current.copies.filter(name => !old.copies.includes(name));
    if (!made.length && old.copies.some(name => !current.copies.includes(name))) unverified.push(target);
    return made.length ? [{ target, copies: made.map(name => join(target.data, name)) }] : [];
  });
  const previous = stopped.filter(target => !unverified.includes(target) && !migrated.some(entry => entry.target === target));
  const down = restart(previous);
  for (const target of down) run(target, "stop");
  const removedText = `Version ${published.version} did not serve for the ${names(failed)}, so it was removed.`;
  if (migrated.length || unverified.length || down.length) {
    throw new UpdateRefused(removedText +
      unverified.map(target => ` The ${target.name} stays stopped because its profile and migration history could not be verified.` +
        " Check the storage and database versions before restarting.").join("") +
      migrated.map(({ target, copies }) => ` The ${target.name} stays stopped: version ${published.version} began migrating its profile, ` +
        `which the previous version may not open. Its copy from before the migration is ${copies.join(", ")}. Restore that copy ` +
        `while it is stopped, or update to a version that serves, then run zeros ${target.command("start").join(" ")}.`).join("") +
      (down.length ? ` The ${names(down)} did not serve on the previous version either, so it stays stopped. ` +
        `Check its log, then run ${startCommands(down)}.` : "") +
      (previous.length > down.length ? ` The others run the previous version again.` : "") +
      ` A later update skips version ${published.version} unless it is given --retry.`,
    8);
  }
  throw new UpdateRefused(removedText.slice(0, -1) + ` and the services run the previous version again. ` +
    `A later update skips version ${published.version} unless it is given --retry.`);
}
