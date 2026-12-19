// Installs, starts, inspects and removes one per-user service with the
// platform's own manager: launchd (`launchctl`), systemd (`systemctl --user`)
// or Task Scheduler (`schtasks`). Each tool runs by absolute path with fixed
// arguments; the definition itself comes from service-definition.ts.
import { spawnSync } from "node:child_process";
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import path from "node:path";
import { launchdPlist, systemdUnit, windowsTaskXml, type ServiceSpec } from "./service-definition";

export type ServiceRunner = (file: string, args: readonly string[]) => { status: number | null; stdout: string };

export interface ServiceInstallDeps {
  platform?: NodeJS.Platform;
  run?: ServiceRunner;
  home?: string;
  uid?: number;
  user?: string;
  env?: NodeJS.ProcessEnv;
  writeFile?: (file: string, data: string | Buffer) => void;
  removeFile?: (file: string) => void;
  sleep?: (ms: number) => void;
}

export class ServiceInstallError extends Error {}

export interface ServiceState {
  installed: boolean;
  running: boolean;
}

const LAUNCHCTL = "/bin/launchctl";
const SYSTEMCTL = "/usr/bin/systemctl";
const LOGINCTL = "/usr/bin/loginctl";

const systemRun: ServiceRunner = (file, args) => {
  const run = spawnSync(file, [...args], { encoding: "utf8", timeout: 30_000, maxBuffer: 1024 * 1024, windowsHide: true,
    env: { ...process.env, LC_ALL: "C" } });
  return { status: run.error ? null : run.status, stdout: typeof run.stdout === "string" ? run.stdout : "" };
};

function context(deps: ServiceInstallDeps) {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  return {
    platform, env,
    run: deps.run ?? systemRun,
    home: deps.home ?? homedir(),
    uid: deps.uid ?? process.getuid?.() ?? -1,
    user: deps.user ?? userInfo().username,
    writeFile: deps.writeFile ?? ((file: string, data: string | Buffer) => {
      mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      writeFileSync(file, data, { mode: 0o600 });
    }),
    removeFile: deps.removeFile ?? ((file: string) => {
      try { unlinkSync(file); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }),
    sleep: deps.sleep ?? ((ms: number) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }),
    schtasks: path.win32.join(env.SystemRoot ?? "C:\\Windows", "System32", "schtasks.exe"),
  };
}

/** Where the definition lives. Task Scheduler keeps its own copy, so there is no file on Windows. */
export function serviceDefinitionFile(label: string, deps: ServiceInstallDeps = {}): string | null {
  const { platform, home } = context(deps);
  if (platform === "darwin") return path.posix.join(home, "Library", "LaunchAgents", label + ".plist");
  if (platform === "linux") return path.posix.join(home, ".config", "systemd", "user", label + ".service");
  return null;
}

// The user manager starts a few seconds after `loginctl enable-linger`, and
// its bus refuses connections until then.
const MANAGER_WAIT_MS = 10_000;
const MANAGER_POLL_MS = 500;

/**
 * Why `systemctl --user` cannot manage services here, or `null`. Without a
 * user manager (as in an SSH session with no XDG_RUNTIME_DIR) every later
 * step would fail obscurely.
 */
export function systemdUserProblem(deps: ServiceInstallDeps = {}): string | null {
  const { env, run, sleep } = context(deps);
  if (!env.XDG_RUNTIME_DIR) {
    return "No systemd user session is available (XDG_RUNTIME_DIR is not set). Sign in to a full session, or run " +
      "sudo loginctl enable-linger <user> and sign in again, then retry.";
  }
  for (let waited = 0; ; waited += MANAGER_POLL_MS) {
    if (run(SYSTEMCTL, ["--user", "show-environment"]).status === 0) return null;
    if (waited >= MANAGER_WAIT_MS) break;
    sleep(MANAGER_POLL_MS);
  }
  if (lingering(deps)) return "The systemd user manager is still starting. Wait a few seconds, then retry.";
  return "The systemd user manager is not reachable. Sign in to a full session, or run sudo loginctl enable-linger <user> and sign in again, then retry.";
}

/** On Linux, whether the user's services start at boot rather than at their first login. */
export function lingering(deps: ServiceInstallDeps = {}): boolean {
  const { run, user } = context(deps);
  const result = run(LOGINCTL, ["show-user", user, "--property=Linger", "--value"]);
  return result.status === 0 && result.stdout.trim() === "yes";
}

export function installService(spec: ServiceSpec, deps: ServiceInstallDeps = {}): void {
  const c = context(deps);
  const must = (file: string, args: readonly string[], what: string) => {
    if (c.run(file, args).status !== 0) throw new ServiceInstallError(what);
  };
  if (c.platform === "darwin") {
    const file = serviceDefinitionFile(spec.label, deps)!;
    c.writeFile(file, launchdPlist(spec));
    c.run(LAUNCHCTL, ["bootout", `gui/${c.uid}/${spec.label}`]);
    must(LAUNCHCTL, ["bootstrap", `gui/${c.uid}`, file], "launchd did not load the service.");
    return;
  }
  if (c.platform === "linux") {
    const problem = systemdUserProblem(deps);
    if (problem) throw new ServiceInstallError(problem);
    c.writeFile(serviceDefinitionFile(spec.label, deps)!, systemdUnit(spec));
    must(SYSTEMCTL, ["--user", "daemon-reload"], "systemd did not read the service.");
    c.run(SYSTEMCTL, ["--user", "reset-failed", spec.label + ".service"]);
    must(SYSTEMCTL, ["--user", "enable", "--now", spec.label + ".service"], "systemd did not start the service.");
    return;
  }
  if (c.platform === "win32") {
    // schtasks reads the definition from a file, in UTF-16 as it declares.
    const file = path.win32.join(spec.logDirectory, spec.label + ".task.xml");
    c.writeFile(file, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(windowsTaskXml(spec, windowsUser(c.env, c.user)), "utf16le")]));
    try {
      must(c.schtasks, ["/Create", "/TN", spec.label, "/XML", file, "/F"], "Task Scheduler did not accept the service.");
    } finally { c.removeFile(file); }
    must(c.schtasks, ["/Run", "/TN", spec.label], "Task Scheduler did not start the service.");
    return;
  }
  throw new ServiceInstallError("Services need macOS, Windows or Linux.");
}

const KICKSTART_ATTEMPTS = 10;
const KICKSTART_RETRY_MS = 1000;

/** Starts it again, also after a permanent stop or too many crashes. */
export function startService(label: string, deps: ServiceInstallDeps = {}): void {
  const c = context(deps);
  let status: number | null;
  if (c.platform === "darwin") {
    const target = `gui/${c.uid}/${label}`;
    for (let attempt = 1; ; attempt++) {
      status = c.run(LAUNCHCTL, ["kickstart", "-k", target]).status;
      if (status === 0 || attempt >= KICKSTART_ATTEMPTS) break;
      // launchd refuses while the last run is still ending, as just after a stop, and for a job it no longer has loaded.
      if (c.run(LAUNCHCTL, ["print", target]).status !== 0) c.run(LAUNCHCTL, ["bootstrap", `gui/${c.uid}`, serviceDefinitionFile(label, deps)!]);
      c.sleep(KICKSTART_RETRY_MS);
    }
  } else if (c.platform === "linux") {
    c.run(SYSTEMCTL, ["--user", "reset-failed", label + ".service"]);
    status = c.run(SYSTEMCTL, ["--user", "restart", label + ".service"]).status;
  } else if (c.platform === "win32") status = c.run(c.schtasks, ["/Run", "/TN", label]).status;
  else status = null;
  if (status !== 0) throw new ServiceInstallError("The service could not be started. Check host service status.");
}

/** Unloads and removes it; `false` when it was not installed. */
export function uninstallService(label: string, deps: ServiceInstallDeps = {}): boolean {
  const c = context(deps);
  const installed = serviceState(label, deps).installed;
  if (c.platform === "darwin") {
    c.run(LAUNCHCTL, ["bootout", `gui/${c.uid}/${label}`]);
    c.removeFile(serviceDefinitionFile(label, deps)!);
  } else if (c.platform === "linux") {
    c.run(SYSTEMCTL, ["--user", "disable", "--now", label + ".service"]);
    c.removeFile(serviceDefinitionFile(label, deps)!);
    c.run(SYSTEMCTL, ["--user", "daemon-reload"]);
  } else if (c.platform === "win32") {
    if (installed && c.run(c.schtasks, ["/Delete", "/TN", label, "/F"]).status !== 0)
      throw new ServiceInstallError("Task Scheduler did not remove the service.");
  }
  return installed;
}

export function serviceState(label: string, deps: ServiceInstallDeps = {}): ServiceState {
  const c = context(deps);
  if (c.platform === "darwin") {
    const printed = c.run(LAUNCHCTL, ["print", `gui/${c.uid}/${label}`]);
    return { installed: printed.status === 0, running: printed.status === 0 && /^\s*state = running$/m.test(printed.stdout) };
  }
  if (c.platform === "linux") {
    const enabled = c.run(SYSTEMCTL, ["--user", "is-enabled", label + ".service"]);
    const active = c.run(SYSTEMCTL, ["--user", "is-active", label + ".service"]);
    return { installed: enabled.status === 0, running: active.stdout.trim() === "active" };
  }
  if (c.platform === "win32") {
    const query = c.run(c.schtasks, ["/Query", "/TN", label, "/FO", "CSV", "/NH"]);
    return { installed: query.status === 0, running: query.status === 0 && /"Running"/.test(query.stdout) };
  }
  return { installed: false, running: false };
}

/** `DOMAIN\name` for the task's principal. */
function windowsUser(env: NodeJS.ProcessEnv, user: string) {
  return env.USERDOMAIN ? `${env.USERDOMAIN}\\${user}` : user;
}
