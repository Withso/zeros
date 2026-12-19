// The installed launcher's `update` with Zeros services running from it. A
// running host holds the installation's run lock, so the services are
// stopped first and started again afterwards, on the new version.
import { spawnSync } from "node:child_process";
import { join } from "node:path";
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
}

/**
 * The kinds of service Zeros installs: the label prefix, the command whose
 * `service run|status|stop|start` manages one, the flags selecting it, and
 * the command that exits 0 once a restarted one serves.
 */
interface ServiceKind {
  prefix: string;
  scope: readonly string[];
  flags: readonly string[];
  noun: string;
  serves: (selector: readonly string[]) => string[];
}
const KINDS: readonly ServiceKind[] = [
  { prefix: "build.zeros.host.", scope: ["host"], flags: ["--profile"], noun: "host service",
    serves: selector => ["host", "status", ...selector] },
];

interface Target {
  /** For messages: the kind and what it serves. */
  name: string;
  command: (verb: string) => string[];
  serves: string[];
}

/** The services that run from this installation's launcher, of every kind. */
function servicesOf(root: string, deps: ServiceUpdateDeps): Target[] {
  const launcher = join(root, "zeros.cjs");
  return KINDS.flatMap(kind => installedServices(kind.prefix, deps.inventory).flatMap(service => {
    const target = serviceCommand(service, kind.scope, kind.flags);
    if (!target || target.launcher !== launcher) return [];
    const { selector } = target;
    return [{ name: `${kind.noun} for ${selector.filter((_, i) => i % 2).join(" ")}`,
      command: (verb: string) => [...kind.scope, "service", verb, ...selector], serves: kind.serves(selector) }];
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
 * the previous one. If it cannot be removed they stay stopped: the launcher
 * runs the newest version, so starting them would run the failed one.
 */
export function serviceAwareUpdate(root: string, publishLocked: () => PublishedVersion, deps: ServiceUpdateDeps = {}) {
  const log = deps.log ?? (line => console.log(line));
  const cli = deps.cli ?? (args => {
    const run = spawnSync(process.execPath, ["--no-global-search-paths", join(root, "zeros.cjs"), ...args],
      { encoding: "utf8", timeout: 180_000, windowsHide: true });
    return { status: run.error ? null : run.status, output: (run.stdout ?? "") + (run.stderr ?? "") };
  });
  const pause = deps.pause ?? (ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms));
  const run = (target: Target, verb: string) => cli(target.command(verb));
  const running = servicesOf(root, deps).filter(target => /running \(supervisor process \d+\)/.test(run(target, "status").output));
  const start = (targets: readonly Target[]) => targets.filter(target => run(target, "start").status !== 0);
  const names = (targets: readonly Target[]) => targets.map(target => target.name).join(", ");
  const stopped: Target[] = [];
  for (const target of running) {
    if (run(target, "stop").status !== 0) {
      start(stopped);
      throw new UpdateRefused(`The ${target.name} did not stop, so nothing was updated. Check its service status.`);
    }
    stopped.push(target);
    log(`Stopped the ${target.name}.`);
  }
  let published;
  try { published = publishLocked(); } catch (error) {
    start(stopped);
    throw error;
  }
  const serving = (target: Target) => {
    for (const deadline = Date.now() + (deps.healthMs ?? 120_000); ;) {
      if (cli(target.serves).status === 0) return true;
      if (Date.now() >= deadline) return false;
      pause(2000);
    }
  };
  const notStarted = start(stopped);
  const failed = [...notStarted, ...stopped.filter(target => !notStarted.includes(target) && !serving(target))];
  if (!failed.length) {
    for (const target of stopped) log(`Started the ${target.name} on version ${published.version}.`);
    return published.version;
  }
  // Every restarted service stops before the version under it is removed.
  const stillRunning = stopped.filter(target => run(target, "stop").status !== 0);
  let removed = false;
  if (!stillRunning.length) {
    try { published.reject(); removed = true; } catch { /* reported below */ }
  }
  if (!removed) {
    throw new UpdateRefused(`Version ${published.version} did not serve for the ${names(failed)} and could not be removed` +
      (stillRunning.length ? `, because the ${names(stillRunning)} did not stop` : "") +
      `. The services stay stopped so they do not run it. Stop anything that runs from ${root}, run ` +
      `${join(root, "zeros.cjs")} update --roll-back, then start each again: ` +
      stopped.map(target => "zeros " + target.command("start").join(" ")).join("; ") + ".",
    8);
  }
  const unrecovered = start(stopped);
  throw new UpdateRefused(`Version ${published.version} did not serve for the ${names(failed)}, so it was removed and ` +
    `the services run the previous version again. A later update skips version ${published.version} unless it is given --retry.` +
    (unrecovered.length ? ` These did not start again: ${names(unrecovered)}. Check their service status.` : ""));
}
